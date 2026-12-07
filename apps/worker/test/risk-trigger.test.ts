import { describe, expect, it } from "vitest";
import { pollRiskAlerts, type RiskTriggerDeps } from "../src/risk-trigger.js";

// 活动信号告警 → 研判：每条告警只处理一次；同一活动 10 分钟内只起一个研判；批次时间窗往前推 10 分钟
function deps(alerts: string[]) {
  const kv = new Map<string, string>();
  const created: { idempotencyKey: string; input: Record<string, unknown> }[] = [];
  const d: RiskTriggerDeps = {
    redis: {
      lrange: async () => [...alerts],
      set: (async (k: string, v: string) => {
        if (kv.has(k)) return null;
        kv.set(k, v);
        return "OK";
      }) as unknown as RiskTriggerDeps["redis"]["set"],
      del: (async (...ks: string[]) => {
        for (const k of ks) kv.delete(k);
        return ks.length;
      }) as unknown as RiskTriggerDeps["redis"]["del"],
    },
    runs: {
      create: (async (req: { idempotencyKey: string; input: Record<string, unknown> }) => {
        created.push(req);
        return { run: { runId: `run_${created.length}` }, deduplicated: false };
      }) as unknown as RiskTriggerDeps["runs"]["create"],
      markEnqueued: async () => undefined,
    },
    queue: { enqueue: async () => "1-0" } as unknown as RiskTriggerDeps["queue"],
    log: () => undefined,
  };
  return { d, created };
}

const alert = (act: string, code: string, to: string) =>
  JSON.stringify({ activityId: act, window: { from: new Date(Date.parse(to) - 10_000).toISOString(), to, sizeMs: 10_000 }, signal: { code, value: 0.48, threshold: 0.15 }, at: to });

describe("pollRiskAlerts", () => {
  it("同一活动同一波的多个信号只起一个研判；另一个活动单独起；再轮询不重复", async () => {
    const { d, created } = deps([alert("100301", "RISK_HIGH_WIN_RATE", "2026-12-07T12:00:20Z"), alert("100301", "RISK_DRAW_SHARE", "2026-12-07T12:00:10Z"), alert("100401", "RISK_DRAW_SHARE", "2026-12-07T12:00:10Z")]);
    expect(await pollRiskAlerts(d)).toHaveLength(2);
    expect(await pollRiskAlerts(d)).toHaveLength(0);
    const first = created[0]!.input as { ticketText: string; risk: { trigger: { kind: string; window: { from: string; to: string } } } };
    expect(first.risk.trigger.kind).toBe("SIGNAL");
    expect(first.ticketText).toMatch(/风险账号抽奖占比 48%/);
    expect(Date.parse(first.risk.trigger.window.to) - Date.parse(first.risk.trigger.window.from)).toBe(600_000);
  });

  it("坏消息跳过", async () => {
    const { d } = deps(["{bad", JSON.stringify({ foo: 1 })]);
    expect(await pollRiskAlerts(d)).toEqual([]);
  });
});
