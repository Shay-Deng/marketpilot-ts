import { randomUUID } from "node:crypto";
import type { Evidence, ToolResult } from "@marketpilot/contracts";
import type { EvidenceStore, InvocationLog, InvocationRecord, ResultStore, ToolCallRecord } from "@marketpilot/harness";
import type pg from "pg";

// harness 接口的 Postgres 实现：证据库、大结果卸载、步骤去重、审计

export class PgEvidenceStore implements EvidenceStore {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async put(e: Evidence): Promise<void> {
    await this.pool.query(
      `INSERT INTO evidence (run_id, evidence_id, source, level, stage, content_hash, summary, payload, result_ref, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (run_id, evidence_id) DO NOTHING`,
      [e.runId, e.evidenceId, e.source, e.level, e.stage, e.contentHash, e.summary, e.payload === undefined ? null : JSON.stringify(e.payload), e.resultRef ?? null, e.createdAt],
    );
  }

  async get(runId: string, evidenceId: string): Promise<Evidence | undefined> {
    const r = await this.pool.query("SELECT * FROM evidence WHERE run_id = $1 AND evidence_id = $2", [runId, evidenceId]);
    return r.rows[0] ? toEvidence(r.rows[0]) : undefined;
  }

  async list(runId: string): Promise<Evidence[]> {
    const r = await this.pool.query("SELECT * FROM evidence WHERE run_id = $1 ORDER BY created_at, evidence_id", [runId]);
    return r.rows.map(toEvidence);
  }
}

function toEvidence(row: Record<string, unknown>): Evidence {
  return {
    evidenceId: row["evidence_id"] as string,
    runId: row["run_id"] as string,
    source: row["source"] as string,
    level: Number(row["level"]) as Evidence["level"],
    stage: (row["stage"] as Evidence["stage"]) ?? null,
    contentHash: row["content_hash"] as string,
    summary: row["summary"] as string,
    ...(row["payload"] !== null ? { payload: row["payload"] } : {}),
    ...(row["result_ref"] ? { resultRef: row["result_ref"] as string } : {}),
    createdAt: (row["created_at"] as Date).toISOString(),
  };
}

export class PgResultStore implements ResultStore {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async put(runId: string, content: string): Promise<string> {
    const ref = `res_${runId}_${randomUUID().slice(0, 8)}`;
    await this.pool.query("INSERT INTO result_blob (ref, run_id, content) VALUES ($1, $2, $3)", [ref, runId, content]);
    return ref;
  }

  async read(ref: string, offset: number, length: number) {
    const r = await this.pool.query<{ chunk: string; total: number }>(
      "SELECT substr(content, $2 + 1, $3) AS chunk, length(content) AS total FROM result_blob WHERE ref = $1",
      [ref, offset, length],
    );
    return r.rows[0];
  }
}

export class PgInvocationLog implements InvocationLog {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async get(runId: string, stepId: string): Promise<InvocationRecord | undefined> {
    const r = await this.pool.query("SELECT tool, args_hash, result, summary FROM tool_invocation WHERE run_id = $1 AND step_id = $2", [runId, stepId]);
    const row = r.rows[0];
    return row ? { tool: row.tool, argsHash: row.args_hash, result: row.result as ToolResult, summary: row.summary } : undefined;
  }

  // 只有真正执行过才会调用 put；同一个 stepId 再执行一次会让 executions 变成 2（验收断言用它）
  async put(runId: string, stepId: string, rec: InvocationRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO tool_invocation (run_id, step_id, tool, args_hash, result, summary) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (run_id, step_id) DO UPDATE SET executions = tool_invocation.executions + 1`,
      [runId, stepId, rec.tool, rec.argsHash, JSON.stringify(rec.result), rec.summary],
    );
  }
}

export class AuditLog {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async write(runId: string | null, actor: string, action: string, detail: unknown = {}): Promise<void> {
    await this.pool.query("INSERT INTO audit_log (run_id, actor, action, detail) VALUES ($1, $2, $3, $4)", [runId, actor, action, JSON.stringify(detail)]);
  }

  // 工具调用记录（生命周期第 8 步）
  toolRecorder(actor: string) {
    return (r: ToolCallRecord) =>
      this.write(r.runId, actor, "tool.call", { stepId: r.stepId, tool: r.tool, ok: r.ok, errorCode: r.errorCode ?? null, evidenceIds: r.evidenceIds, durationMs: r.durationMs, cached: r.cached });
  }
}
