import { randomUUID } from "node:crypto";
import { CopilotInterrupt, CopilotResult, type CopilotResume, type CopilotRunInput, type RunStatus } from "@marketpilot/contracts";
import type pg from "pg";
import type { Lease } from "./runs.js";

// Copilot 会话仓库（plan-phase2.md M11）：
// 创建 run → worker 跑到 interrupt 就"停车"（状态 WAITING_*，放掉租约）→ gateway 收到回复后写 resume、改回 QUEUED → worker 带着 resume 继续

export interface CopilotSession {
  runId: string;
  request: string;
  pending: CopilotInterrupt | null;
  resume: CopilotResume | null;
  result: CopilotResult | null;
  segments: number;
  updatedAt: string;
}

export type ResumeError = "NOT_FOUND" | "NOT_WAITING" | "KIND_MISMATCH";

// 回复和等待的类型要对得上：反问只收回答，审批只收决定
const RESUME_FOR: Record<CopilotInterrupt["kind"], CopilotResume["kind"]> = { QUESTION: "ANSWER", APPROVAL: "DECISION" };
const WAITING_FOR: Record<CopilotInterrupt["kind"], RunStatus> = { QUESTION: "WAITING_INPUT", APPROVAL: "WAITING_APPROVAL" };

function toSession(r: Record<string, unknown>): CopilotSession {
  const pending = r["pending"] ? CopilotInterrupt.safeParse(r["pending"]) : null;
  const result = r["result"] ? CopilotResult.safeParse(r["result"]) : null;
  return {
    runId: r["run_id"] as string,
    request: r["request"] as string,
    pending: pending?.success ? pending.data : null,
    resume: (r["resume"] as CopilotResume | null) ?? null,
    result: result?.success ? result.data : null,
    segments: Number(r["segments"]),
    updatedAt: (r["updated_at"] as Date).toISOString(),
  };
}

export class CopilotSessionRepo {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  // 幂等创建：同一个幂等键只返回同一个 run
  async create(input: CopilotRunInput, idempotencyKey: string, opts: { createdBy?: string; traceparent?: string } = {}): Promise<{ runId: string; deduplicated: boolean }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const runId = `run_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const traceId = opts.traceparent?.split("-")[1] ?? null;
      const ins = await client.query<{ run_id: string }>(
        `INSERT INTO agent_run (run_id, agent, idempotency_key, status, input, created_by, trace_id, traceparent)
         VALUES ($1, 'copilot', $2, 'QUEUED', $3, $4, $5, $6)
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING run_id`,
        [runId, idempotencyKey, JSON.stringify(input), opts.createdBy ?? null, traceId, opts.traceparent ?? null],
      );
      if (!ins.rows[0]) {
        await client.query("ROLLBACK");
        const ex = await this.pool.query<{ run_id: string; agent: string }>("SELECT run_id, agent FROM agent_run WHERE idempotency_key = $1", [idempotencyKey]);
        if (ex.rows[0]?.agent !== "copilot") throw new Error("幂等键已被其他类型的 run 使用");
        return { runId: ex.rows[0].run_id, deduplicated: true };
      }
      await client.query("INSERT INTO copilot_session (run_id, request) VALUES ($1, $2)", [runId, input.request]);
      await client.query("COMMIT");
      return { runId, deduplicated: false };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async get(runId: string): Promise<CopilotSession | undefined> {
    const r = await this.pool.query("SELECT * FROM copilot_session WHERE run_id = $1", [runId]);
    return r.rows[0] ? toSession(r.rows[0]) : undefined;
  }

  // 停车：受 fence 保护；租约放掉、尝试次数清零（恢复后是新的一段），等待内容落库
  async park(l: Lease, pending: CopilotInterrupt): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query(
        `UPDATE agent_run SET status = $4, lease_owner = NULL, lease_until = NULL, attempts = 0, updated_at = now()
         WHERE run_id = $1 AND lease_owner = $2 AND fence = $3 AND status = 'RUNNING'`,
        [l.runId, l.owner, l.fence, WAITING_FOR[pending.kind]],
      );
      if ((r.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query("UPDATE copilot_session SET pending = $2, resume = NULL, segments = segments + 1, updated_at = now() WHERE run_id = $1", [l.runId, JSON.stringify(pending)]);
      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // 提交回复：只有停着的 run 能收，类型要对得上；成功后 run 回到 QUEUED，调用方负责入队
  async submitResume(runId: string, resume: CopilotResume, audit?: { ticketId?: string; detail?: unknown }): Promise<{ ok: true; pending: CopilotInterrupt } | { ok: false; error: ResumeError }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query<{ status: string; pending: unknown }>(
        "SELECT r.status, s.pending FROM agent_run r JOIN copilot_session s USING (run_id) WHERE r.run_id = $1 FOR UPDATE OF r",
        [runId],
      );
      const row = r.rows[0];
      const fail = async (error: ResumeError) => {
        await client.query("ROLLBACK");
        return { ok: false as const, error };
      };
      if (!row) return await fail("NOT_FOUND");
      const pending = CopilotInterrupt.safeParse(row.pending);
      if (!pending.success || row.status !== WAITING_FOR[pending.data.kind]) return await fail("NOT_WAITING");
      if (RESUME_FOR[pending.data.kind] !== resume.kind) return await fail("KIND_MISMATCH");
      await client.query("UPDATE copilot_session SET resume = $2, pending = NULL, updated_at = now() WHERE run_id = $1", [runId, JSON.stringify(resume)]);
      await client.query("UPDATE agent_run SET status = 'QUEUED', enqueued_at = now(), updated_at = now() WHERE run_id = $1", [runId]);
      await client.query(
        "INSERT INTO copilot_decision (run_id, kind, decision, approver, idempotency_key, ticket_id, detail) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [
          runId,
          resume.kind,
          resume.kind === "DECISION" ? resume.decision : null,
          resume.kind === "DECISION" ? resume.approver : null,
          pending.data.kind === "APPROVAL" ? pending.data.card.idempotencyKey : null,
          audit?.ticketId ?? null,
          JSON.stringify(audit?.detail ?? (resume.kind === "ANSWER" ? { text: resume.text } : { feedback: resume.feedback ?? null })),
        ],
      );
      await client.query("COMMIT");
      return { ok: true, pending: pending.data };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async saveResult(runId: string, result: CopilotResult): Promise<void> {
    await this.pool.query("UPDATE copilot_session SET result = $2, pending = NULL, resume = NULL, updated_at = now() WHERE run_id = $1", [runId, JSON.stringify(result)]);
  }

  async listRecent(limit = 20): Promise<(CopilotSession & { status: RunStatus; createdAt: string })[]> {
    const r = await this.pool.query(
      "SELECT s.*, r.status, r.created_at FROM copilot_session s JOIN agent_run r USING (run_id) ORDER BY r.created_at DESC LIMIT $1",
      [limit],
    );
    return r.rows.map((x) => ({ ...toSession(x), status: x["status"] as RunStatus, createdAt: (x["created_at"] as Date).toISOString() }));
  }
}
