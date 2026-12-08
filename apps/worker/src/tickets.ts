import { createHash } from "node:crypto";
import type { MarketingReadPort, RcaReport, TriageLabel } from "@marketpilot/contracts";
import type { ModelGateway } from "@marketpilot/harness";
import type { Ontology } from "@marketpilot/operators";
import { BurstWatcher, IncidentEngine, MINUTE, minuteOf, rcaInputOf, soloKeyOf, type StartRcaRequest, type TicketCounter, triageTicket } from "@marketpilot/triage";
import type { TicketBurstDecision } from "@marketpilot/operators";
import type { Redis } from "ioredis";
import type pg from "pg";
import { PgIncidentStore } from "./db/incidents.js";
import type { RunRepo } from "./db/runs.js";
import { type TicketRow, TicketRepo, ticketTextOf } from "./db/tickets.js";
import type { RunPriority, RunQueue } from "./queue.js";

// 工单分诊与归并的 worker 侧（design.md §工作流③）
//   分诊循环：领 NEW 工单 → 类别 + 规则 + 隔离抽取 → 记计数 → 按标签分流
//     规则看不懂 → 规则答疑 run（run 类型仍是 faq）；无关 → 模板答复；结果不对 / 系统报错 → 挂 incident
//   核对循环：每秒一次，200 人之外限速 5 人/秒；顺带出补发卡、关安静的 incident、补收漏掉的代表 run 结论
//   突发循环：每分钟看一次 10 分钟滑动窗口
//   核对、突发两个循环多个 worker 只跑一份（Redis 锁）

export const IRRELEVANT_REPLY = "你的反馈和抽奖活动关系不大，我们已经记下。如果是抽奖结果或发奖方面的问题，可以描述一下具体是哪一次抽奖，我们再帮你核对。";

// Redis 计数：每分钟一个 HyperLogLog，保留 2 天；pairs 用有序集合记 (活动, 标签) 最后一次出现的时间
const TTL_S = 2 * 24 * 3600;
const tk = {
  hll: (a: string, l: string, m: number) => `mp:tk:{${a}}:u:${l}:${m}`,
  pairs: "mp:tk:pairs",
  first: "mp:tk:first",
  state: (a: string, l: string) => `mp:tk:{${a}}:state:${l}`,
};

export class RedisTicketCounter implements TicketCounter {
  private readonly r: Redis;
  constructor(r: Redis) {
    this.r = r;
  }
  async record(activityId: string, label: TriageLabel, userId: string, atMs: number): Promise<void> {
    const m = minuteOf(atMs);
    const p = `${activityId}|${label}`;
    await this.r
      .multi()
      .pfadd(tk.hll(activityId, label, m), userId)
      .expire(tk.hll(activityId, label, m), TTL_S)
      .zadd(tk.pairs, "GT", atMs, p)
      .hsetnx(tk.first, p, String(m))
      .exec();
  }
  async distinct(activityId: string, label: TriageLabel, from: number, to: number): Promise<number> {
    const keys: string[] = [];
    for (let x = from; x <= to; x += MINUTE) keys.push(tk.hll(activityId, label, x));
    return keys.length ? this.r.pfcount(...keys) : 0;
  }
  async pairs(sinceMs: number): Promise<{ activityId: string; label: TriageLabel; firstMs: number }[]> {
    // 太久没出现的 (活动, 标签) 清掉，下一次出现从头计算基线
    const stale = await this.r.zrangebyscore(tk.pairs, "-inf", `(${Date.now() - TTL_S * 1000}`);
    if (stale.length) await this.r.multi().zrem(tk.pairs, ...stale).hdel(tk.first, ...stale).exec();
    const live = await this.r.zrangebyscore(tk.pairs, sinceMs, "+inf");
    if (!live.length) return [];
    const firsts = await this.r.hmget(tk.first, ...live);
    return live.map((p, i) => {
      const [activityId, label] = p.split("|") as [string, TriageLabel];
      return { activityId, label, firstMs: Number(firsts[i] ?? minuteOf(sinceMs)) };
    });
  }
  async getState(activityId: string, label: TriageLabel): Promise<{ streak: number; alertedKey: string | null } | null> {
    const raw = await this.r.get(tk.state(activityId, label));
    if (!raw) return null;
    const s = JSON.parse(raw) as { streak: number; alertedKey: string | null };
    return { streak: s.streak, alertedKey: s.alertedKey };
  }
  async setState(activityId: string, label: TriageLabel, s: { streak: number; alertedKey: string | null; last: TicketBurstDecision & { minuteMs: number } }): Promise<void> {
    await this.r.set(tk.state(activityId, label), JSON.stringify(s), "EX", TTL_S);
  }
  // 页面展示用：最近一次突发判定
  async lastDecision(activityId: string, label: TriageLabel): Promise<(TicketBurstDecision & { minuteMs: number }) | null> {
    const raw = await this.r.get(tk.state(activityId, label));
    return raw ? ((JSON.parse(raw) as { last?: TicketBurstDecision & { minuteMs: number } }).last ?? null) : null;
  }
}

export interface TicketServiceDeps {
  pool: pg.Pool;
  redis: Redis;
  runs: Pick<RunRepo, "create" | "markEnqueued" | "get">;
  queue: Pick<RunQueue, "enqueue">;
  ontology: Ontology;
  // 没接真实底座时不归并：结果不对 / 系统报错的工单直接转人工
  port: MarketingReadPort | null;
  modelFor: (key: string) => ModelGateway | null;
  owner: string;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export class TicketService {
  readonly tickets: TicketRepo;
  readonly store: PgIncidentStore;
  readonly counter: RedisTicketCounter;
  readonly engine: IncidentEngine | null;
  readonly burst: BurstWatcher;
  private readonly d: TicketServiceDeps;

  constructor(d: TicketServiceDeps) {
    this.d = d;
    this.tickets = new TicketRepo(d.pool);
    this.store = new PgIncidentStore(d.pool);
    this.counter = new RedisTicketCounter(d.redis);
    this.engine = d.port
      ? new IncidentEngine({ store: this.store, ontology: d.ontology, port: d.port, startRca: (r) => this.startRca(r), log: d.log })
      : null;
    this.burst = new BurstWatcher({
      counter: this.counter,
      store: this.store,
      onAlert: async (a) => {
        d.log("工单突发告警", { incidentKey: a.incidentKey, activityId: a.activityId, label: a.label, reason: a.decision.reason });
        // 结果不对的突发：做一次出奖分布检验（design §工作流③ 概率类投诉）；读底座失败只记日志，不影响告警
        try {
          const r = await this.engine?.onBurst(a.incidentKey);
          if (r) d.log(r.verdict === "DEVIATED" ? "出奖分布偏离配置" : "出奖分布检验", { incidentKey: a.incidentKey, activityId: a.activityId, verdict: r.verdict, reason: r.reason });
        } catch (err) {
          d.log("出奖分布检验失败", { incidentKey: a.incidentKey, err: err instanceof Error ? err.message : String(err) });
        }
      },
    });
  }

  // 代表的 RCA：幂等键按 (incident, 组, 第几次) 算，重复调用不会多建；
  //   无断点组员的单独排查按 (工单, 发起时间) 算
  private async startRca(r: StartRcaRequest): Promise<string> {
    const { run, deduplicated } = await this.d.runs.create(
      {
        agent: "rca",
        idempotencyKey: r.solo ? soloKeyOf(r.rep.ticketId, r.solo.soloAt) : `grp-${sha(`${r.incidentKey}|${r.groupKey}`).slice(0, 24)}-${r.attempt}`,
        input: rcaInputOf(r.rep, r.groupKey),
      },
      { createdBy: `incident:${r.incidentKey}` },
    );
    if (!deduplicated) {
      await this.d.queue.enqueue(run.runId, undefined, r.priority as RunPriority);
      await this.d.runs.markEnqueued(run.runId);
    }
    return run.runId;
  }

  // 分诊一张工单
  async triage(t: TicketRow): Promise<void> {
    const ticketText = ticketTextOf(t);
    const out = await triageTicket(this.d.modelFor(`ticket:${t.ticketId}`), {
      ticketText,
      content: t.content,
      category: t.category,
      fromDrawRecord: Boolean(t.drawAt),
    });
    const label = out.signals.final;
    const claim = out.extract?.claim ?? t.content.slice(0, 200);
    await this.counter.record(t.activityId, label, t.userId, Date.parse(t.reportedAt));
    const base = { label, signals: out.signals, extract: out.extract };

    if (label === "IRRELEVANT") {
      await this.tickets.triaged(t.ticketId, { ...base, status: "ANSWERED", reply: IRRELEVANT_REPLY });
      return;
    }
    if (label === "RULES_CONFUSED") {
      const { run, deduplicated } = await this.d.runs.create(
        {
          agent: "faq",
          idempotencyKey: `faq-${t.ticketId}`,
          input: { ticketText, userId: t.userId, activityId: t.activityId, reportedAt: t.reportedAt, ticketId: t.ticketId, ...(t.drawAt ? { drawAt: t.drawAt } : {}) },
        },
        { createdBy: `ticket:${t.ticketId}` },
      );
      if (!deduplicated) {
        await this.d.queue.enqueue(run.runId);
        await this.d.runs.markEnqueued(run.runId);
      }
      await this.tickets.triaged(t.ticketId, { ...base, status: "ROUTED", runId: run.runId });
      return;
    }
    if (!this.engine) {
      await this.tickets.triaged(t.ticketId, { ...base, status: "ANSWERED", reply: "没有接入底座，已转人工客服核实。" });
      return;
    }
    // 先记下分诊结果再挂 incident：挂的过程中失败，重领时不用再调模型
    await this.tickets.triaged(t.ticketId, { ...base, status: "TRIAGING" });
    const m = await this.engine.attach({
      ticketId: t.ticketId,
      userId: t.userId,
      activityId: t.activityId,
      label,
      ticketText,
      claim,
      reportedAt: t.reportedAt,
      drawAt: t.drawAt,
      drawAwardId: t.drawAwardId,
    });
    await this.tickets.triaged(t.ticketId, { ...base, status: "ROUTED", incidentKey: m.incidentKey });
  }

  async triageBatch(limit = 10): Promise<number> {
    const claimed = await this.tickets.claim(this.d.owner, limit);
    for (const t of claimed) {
      try {
        // 已经分诊过、只是挂 incident 失败的：沿用分诊结果，不再调模型
        if (t.signals && t.label && (t.label === "RESULT_WRONG" || t.label === "SYSTEM_ERROR") && this.engine) {
          const existing = await this.store.getMember(t.ticketId);
          const m =
            existing ??
            (await this.engine.attach({
              ticketId: t.ticketId,
              userId: t.userId,
              activityId: t.activityId,
              label: t.label,
              ticketText: ticketTextOf(t),
              claim: t.extract?.claim ?? t.content.slice(0, 200),
              reportedAt: t.reportedAt,
              drawAt: t.drawAt,
              drawAwardId: t.drawAwardId,
            }));
          await this.tickets.triaged(t.ticketId, { status: "ROUTED", label: t.label, signals: t.signals, extract: t.extract, incidentKey: m.incidentKey });
          continue;
        }
        await this.triage(t);
      } catch (err) {
        this.d.log("工单分诊失败，稍后重试", { ticketId: t.ticketId, err: err instanceof Error ? err.message : String(err) });
        await this.tickets.failed(t.ticketId, err instanceof Error ? err.message : String(err), false).catch(() => undefined);
      }
    }
    return claimed.length;
  }

  // 代表 run 结束（worker 执行完、或 gateway 取消）：把结论挂到组上
  async onRunFinished(runId: string): Promise<void> {
    if (!this.engine) return;
    const run = await this.d.runs.get(runId);
    if (!run || !["DONE", "FAILED", "CANCELLED"].includes(run.status)) return;
    await this.engine.onRunFinished(runId, { status: run.status, report: run.status === "DONE" ? (run.report as RcaReport | null) : null });
  }

  // 补收：组的代表 run 已经结束、组还没有结论（结束时 worker 正好重启之类）；
  //   单独排查的 run 已经结束、组员还在 SOLO（含 gateway 上人工发起的单独排查，worker 只在这里收）
  async sweepFinishedRuns(): Promise<void> {
    const r = await this.d.pool.query<{ run_id: string }>(
      `(SELECT g.run_id FROM incident_group g JOIN agent_run r ON r.run_id = g.run_id
         WHERE g.conclusion IS NULL AND r.status IN ('DONE', 'FAILED', 'CANCELLED') LIMIT 20)
       UNION ALL
       (SELECT m.run_id FROM incident_member m JOIN agent_run r ON r.run_id = m.run_id
         WHERE m.status = 'SOLO' AND r.status IN ('DONE', 'FAILED', 'CANCELLED') LIMIT 20)`,
    );
    for (const row of r.rows) await this.onRunFinished(row.run_id);
  }
}

// 只让一个 worker 跑的循环：SET NX 抢锁，持有期间续期
export async function singletonLoop(
  redis: Redis,
  name: string,
  owner: string,
  everyMs: number,
  body: () => Promise<void>,
  stopped: () => boolean,
  log: (msg: string, extra?: Record<string, unknown>) => void,
): Promise<void> {
  const key = `mp:lock:${name}`;
  const ttl = Math.max(everyMs * 5, 10_000);
  while (!stopped()) {
    const held = (await redis.set(key, owner, "PX", ttl, "NX").catch(() => null)) === "OK" || (await redis.get(key).catch(() => null)) === owner;
    if (held) {
      await redis.pexpire(key, ttl).catch(() => undefined);
      await body().catch((err: unknown) => log(`${name} 循环出错`, { err: err instanceof Error ? err.message : String(err) }));
    }
    // 分段睡，退出时不用等满一个周期
    const until = Date.now() + (held ? everyMs : Math.max(everyMs, 5000));
    while (!stopped() && Date.now() < until) await new Promise((r) => setTimeout(r, Math.min(1000, until - Date.now())));
  }
  if ((await redis.get(key).catch(() => null)) === owner) await redis.del(key).catch(() => undefined);
}
