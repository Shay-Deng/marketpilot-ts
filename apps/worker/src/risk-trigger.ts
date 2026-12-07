import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type { RunRepo } from "./db/runs.js";
import type { RunQueue } from "./queue.js";

// 活动信号告警 → 风控研判（plan-phase2.md M16；design §研判与处置：告警后才启动、§研判 Agent 的内部流程 1 唤醒包）
// 流水线的检测任务把触发的信号推进 mp:alerts（列表，最新的在前）。这里每 10 秒看一眼最近的告警：
//   - 每条告警只处理一次（SET NX）；
//   - 同一个活动 10 分钟内只起一个研判：同一波薅羊毛常常同时触发 ①②③，研判一次看全部证据就够了
// 批次时间窗取告警窗口往前 10 分钟（开场 10 秒窗口太短，装不下一整批开抽）

export const ALERTS_KEY = "mp:alerts";
const SEEN_TTL_S = 86_400;
const ACTIVITY_COOLDOWN_S = 600;
const LOOKBACK_MS = 10 * 60_000;

const SIGNAL_NAMES: Record<string, string> = {
  RISK_DRAW_SHARE: "风险账号抽奖占比",
  RISK_STOCK_TAKE: "高价值库存被风险账号拿走",
  RISK_HIGH_WIN_RATE: "风险账号高价值中奖率偏高",
};

export interface StreamAlert {
  activityId: string;
  window: { from: string; to: string; sizeMs: number };
  signal: { code: string; value: number; threshold: number; awardId?: number };
  at: string;
}

export interface RiskTriggerDeps {
  redis: Pick<Redis, "lrange" | "set" | "del">;
  runs: Pick<RunRepo, "create" | "markEnqueued">;
  queue: Pick<RunQueue, "enqueue">;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;

export function alertText(a: StreamAlert): string {
  const name = SIGNAL_NAMES[a.signal.code] ?? a.signal.code;
  const value = a.signal.code === "RISK_HIGH_WIN_RATE" ? `${a.signal.value.toFixed(1)} 倍` : pct(a.signal.value);
  const limit = a.signal.code === "RISK_HIGH_WIN_RATE" ? `${a.signal.threshold} 倍` : pct(a.signal.threshold);
  return `活动 ${a.activityId} 风控告警：${name} ${value}（阈值 ${limit}${a.signal.awardId ? `，奖品 ${a.signal.awardId}` : ""}），窗口 ${a.window.from.slice(11, 19)}～${a.window.to.slice(11, 19)}`;
}

// 返回这一轮新建的研判 run
export async function pollRiskAlerts(d: RiskTriggerDeps): Promise<string[]> {
  const raw = await d.redis.lrange(ALERTS_KEY, 0, 49);
  const created: string[] = [];
  // 列表最新在前，倒过来按时间顺序处理
  for (const s of raw.reverse()) {
    let a: StreamAlert;
    try {
      a = JSON.parse(s) as StreamAlert;
    } catch {
      continue;
    }
    if (!a.activityId || !a.window?.to || !a.signal?.code) continue;
    const id = createHash("sha256").update(s).digest("hex").slice(0, 24);
    if ((await d.redis.set(`mp:risk-alert:${id}`, "1", "EX", SEEN_TTL_S, "NX")) !== "OK") continue;
    if ((await d.redis.set(`mp:risk-cooldown:{${a.activityId}}`, id, "EX", ACTIVITY_COOLDOWN_S, "NX")) !== "OK") {
      d.log("同一活动 10 分钟内已有研判，告警并入", { activityId: a.activityId, signal: a.signal.code });
      continue;
    }
    try {
      const to = a.window.to;
      const from = new Date(Math.min(Date.parse(a.window.from), Date.parse(to) - LOOKBACK_MS)).toISOString();
      const ticketText = alertText(a);
      const { run, deduplicated } = await d.runs.create(
        {
          agent: "risk",
          idempotencyKey: `risk-alert-${id}`,
          input: {
            ticketText,
            activityId: a.activityId,
            risk: { activityId: a.activityId, trigger: { kind: "SIGNAL", code: a.signal.code, value: a.signal.value, threshold: a.signal.threshold, ...(a.signal.awardId ? { awardId: a.signal.awardId } : {}), window: { from, to }, note: ticketText.slice(0, 300) } },
          },
        },
        { createdBy: `alert:${a.signal.code}` },
      );
      if (!deduplicated) {
        await d.queue.enqueue(run.runId);
        await d.runs.markEnqueued(run.runId);
      }
      created.push(run.runId);
      d.log("活动信号触发研判", { activityId: a.activityId, signal: a.signal.code, runId: run.runId });
    } catch (err) {
      // 没建成：放掉标记，下一轮再试
      await d.redis.del(`mp:risk-alert:${id}`, `mp:risk-cooldown:{${a.activityId}}`);
      throw err;
    }
  }
  return created;
}

export async function riskTriggerLoop(d: RiskTriggerDeps & { stopped: () => boolean; intervalMs?: number }): Promise<void> {
  while (!d.stopped()) {
    try {
      await pollRiskAlerts(d);
    } catch (err) {
      d.log("研判触发失败", { err: String(err) });
    }
    await new Promise((r) => setTimeout(r, d.intervalMs ?? 10_000));
  }
}
