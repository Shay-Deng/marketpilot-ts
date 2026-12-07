import { randomUUID } from "node:crypto";
import type { FaqReport, RcaReport, RiskBrief, RunEvent, RunEventDraft, RunStatus, SubmitRunRequest } from "@marketpilot/contracts";
import type pg from "pg";

// agent_run / run_event 仓库：gateway 提交和订阅、worker 领取和收尾都用它

export interface RunRow {
  runId: string;
  agent: string;
  status: RunStatus;
  input: SubmitRunRequest["input"];
  datasetId: string | null;
  report: RcaReport | null;
  stats: { steps: number; modelRounds: number; durationMs: number } | null;
  error: string | null;
  leaseOwner: string | null;
  leaseUntil: string | null;
  fence: number;
  attempts: number;
  traceId: string | null;
  traceparent: string | null;
  // 谁提交的：排查台是 IP；底座抽奖页的用户反馈是 raffle:<用户 ID>
  createdBy: string | null;
  createdAt: string;
  finishedAt: string | null;
}

function toRun(r: Record<string, unknown>): RunRow {
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
  return {
    runId: r["run_id"] as string,
    agent: r["agent"] as string,
    status: r["status"] as RunStatus,
    input: r["input"] as RunRow["input"],
    datasetId: (r["dataset_id"] as string | null) ?? null,
    report: (r["report"] as RcaReport | null) ?? null,
    stats: (r["stats"] as RunRow["stats"]) ?? null,
    error: (r["error"] as string | null) ?? null,
    leaseOwner: (r["lease_owner"] as string | null) ?? null,
    leaseUntil: iso(r["lease_until"]),
    fence: Number(r["fence"]),
    attempts: Number(r["attempts"]),
    traceId: (r["trace_id"] as string | null) ?? null,
    traceparent: (r["traceparent"] as string | null) ?? null,
    createdBy: (r["created_by"] as string | null) ?? null,
    createdAt: iso(r["created_at"])!,
    finishedAt: iso(r["finished_at"]),
  };
}

export interface Lease {
  runId: string;
  owner: string;
  fence: number;
}

export const RUN_EVENT_CHANNEL = "run_event";

export class RunRepo {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  // 幂等提交：同一个幂等键只返回同一个 run
  async create(req: SubmitRunRequest, opts: { createdBy?: string; traceparent?: string } = {}): Promise<{ run: RunRow; deduplicated: boolean }> {
    const runId = `run_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const traceId = opts.traceparent?.split("-")[1] ?? null;
    const ins = await this.pool.query(
      `INSERT INTO agent_run (run_id, agent, idempotency_key, status, input, dataset_id, created_by, trace_id, traceparent)
       VALUES ($1, $2, $3, 'QUEUED', $4, $5, $6, $7, $8)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [runId, req.agent, req.idempotencyKey, JSON.stringify(req.input), req.datasetId ?? null, opts.createdBy ?? null, traceId, opts.traceparent ?? null],
    );
    if (ins.rows[0]) return { run: toRun(ins.rows[0]), deduplicated: false };
    const existing = await this.pool.query("SELECT * FROM agent_run WHERE idempotency_key = $1", [req.idempotencyKey]);
    return { run: toRun(existing.rows[0]), deduplicated: true };
  }

  async get(runId: string): Promise<RunRow | undefined> {
    const r = await this.pool.query("SELECT * FROM agent_run WHERE run_id = $1", [runId]);
    return r.rows[0] ? toRun(r.rows[0]) : undefined;
  }

  // 风控研判等其他 Agent 的 run 列表
  async listRecentByAgent(agent: string, limit = 20): Promise<RunRow[]> {
    const r = await this.pool.query("SELECT * FROM agent_run WHERE agent = $1 ORDER BY created_at DESC LIMIT $2", [agent, limit]);
    return r.rows.map(toRun);
  }

  async listRecent(limit = 20): Promise<RunRow[]> {
    // 排查台只列 RCA 的 run；Copilot 的会话由 CopilotSessionRepo 列
    const r = await this.pool.query("SELECT * FROM agent_run WHERE agent = 'rca' ORDER BY created_at DESC LIMIT $1", [limit]);
    return r.rows.map(toRun);
  }

  // 抢租约：没人持有或租约已过期才能抢到；抢到时 fence 加一
  async acquireLease(runId: string, owner: string, leaseMs: number): Promise<Lease | null> {
    const r = await this.pool.query<{ fence: string }>(
      `UPDATE agent_run
         SET lease_owner = $2, lease_until = now() + make_interval(secs => $3::double precision / 1000),
             fence = fence + 1, attempts = attempts + 1, status = 'RUNNING', updated_at = now()
       WHERE run_id = $1 AND status IN ('QUEUED', 'RUNNING')
         AND (lease_owner IS NULL OR lease_until < now())
       RETURNING fence`,
      [runId, owner, leaseMs],
    );
    const row = r.rows[0];
    return row ? { runId, owner, fence: Number(row.fence) } : null;
  }

  // 续租：0 行表示租约已被接管或 run 已被取消，调用方必须立即停止
  async renewLease(l: Lease, leaseMs: number): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE agent_run SET lease_until = now() + make_interval(secs => $4::double precision / 1000), updated_at = now()
       WHERE run_id = $1 AND lease_owner = $2 AND fence = $3 AND status = 'RUNNING'`,
      [l.runId, l.owner, l.fence, leaseMs],
    );
    return (r.rowCount ?? 0) > 0;
  }

  // 收尾：同样受 fence 保护，旧 worker 写不进来
  async finish(l: Lease, status: RunStatus, fields: { report?: RcaReport | FaqReport | RiskBrief; stats?: RunRow["stats"]; error?: string }): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE agent_run
         SET status = $4, report = $5, stats = $6, error = $7, lease_owner = NULL, lease_until = NULL,
             finished_at = now(), updated_at = now()
       WHERE run_id = $1 AND lease_owner = $2 AND fence = $3`,
      [l.runId, l.owner, l.fence, status, fields.report ? JSON.stringify(fields.report) : null, fields.stats ? JSON.stringify(fields.stats) : null, fields.error ?? null],
    );
    return (r.rowCount ?? 0) > 0;
  }

  // 把租约让出来（比如进程优雅退出），不改状态，交给其他 worker 接手
  async releaseLease(l: Lease): Promise<void> {
    await this.pool.query("UPDATE agent_run SET lease_owner = NULL, lease_until = NULL WHERE run_id = $1 AND lease_owner = $2 AND fence = $3", [l.runId, l.owner, l.fence]);
  }

  async cancel(runId: string): Promise<boolean> {
    const r = await this.pool.query(
      "UPDATE agent_run SET status = 'CANCELLED', finished_at = now(), updated_at = now() WHERE run_id = $1 AND status IN ('QUEUED', 'RUNNING', 'WAITING_INPUT', 'WAITING_APPROVAL')",
      [runId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  // 记录入队时间：reaper 据此判断排队消息是不是丢了
  async markEnqueued(runId: string): Promise<void> {
    await this.pool.query("UPDATE agent_run SET enqueued_at = now() WHERE run_id = $1", [runId]);
  }

  // reaper 用（plan.md §3 #14）：租约过期且没结束的 run，或者排队超过 60 秒还没人领的 run（消息可能丢了）
  async listOrphans(limit = 50): Promise<{ runId: string; traceparent: string | null }[]> {
    const r = await this.pool.query<{ run_id: string; traceparent: string | null }>(
      `SELECT run_id, traceparent FROM agent_run
       WHERE (status = 'RUNNING' AND (lease_until IS NULL OR lease_until < now()) AND coalesce(enqueued_at, created_at) < now() - interval '10 seconds')
          OR (status = 'QUEUED' AND coalesce(enqueued_at, created_at) < now() - interval '60 seconds')
       ORDER BY created_at LIMIT $1`,
      [limit],
    );
    return r.rows.map((x) => ({ runId: x.run_id, traceparent: x.traceparent }));
  }

  // 事件先落库再推送：序号在 agent_run.event_seq 上原子递增，再 NOTIFY 让 gateway 推给订阅者
  async appendEvent(e: RunEventDraft): Promise<RunEvent> {
    const r = await this.pool.query<{ seq: number; at: Date }>(
      `WITH s AS (UPDATE agent_run SET event_seq = event_seq + 1 WHERE run_id = $1 RETURNING event_seq)
       INSERT INTO run_event (run_id, seq, type, payload) SELECT $1, event_seq, $2, $3 FROM s RETURNING seq, at`,
      [e.runId, e.type, JSON.stringify(e.payload)],
    );
    const row = r.rows[0];
    if (!row) throw new Error(`run ${e.runId} 不存在`);
    await this.pool.query("SELECT pg_notify($1, $2)", [RUN_EVENT_CHANNEL, `${e.runId}:${row.seq}`]);
    return { ...e, seq: row.seq, at: row.at.toISOString() } as RunEvent;
  }

  async eventsAfter(runId: string, afterSeq: number, limit = 500): Promise<RunEvent[]> {
    const r = await this.pool.query<{ run_id: string; seq: number; type: string; payload: unknown; at: Date }>(
      "SELECT run_id, seq, type, payload, at FROM run_event WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
      [runId, afterSeq, limit],
    );
    return r.rows.map((x) => ({ runId: x.run_id, seq: x.seq, type: x.type, payload: x.payload, at: x.at.toISOString() }) as RunEvent);
  }
}
