import type { TicketCategory, TicketExtract, TicketSource, TicketStatus, TriageLabel, TriageSignals } from "@marketpilot/contracts";
import type pg from "pg";

// 工单表（design.md §工作流③）：gateway 落库，worker 的分诊循环领走处理

export interface TicketRow {
  ticketId: string;
  source: TicketSource;
  userId: string;
  activityId: string;
  content: string;
  category: TicketCategory;
  drawAt: string | null;
  drawAwardId: string | null;
  reportedAt: string;
  createdBy: string | null;
  status: TicketStatus;
  label: TriageLabel | null;
  signals: TriageSignals | null;
  extract: TicketExtract | null;
  runId: string | null;
  incidentKey: string | null;
  reply: string | null;
  // 人工答复：谁、什么时候（design §无断点的工单与人工队列）
  repliedBy: string | null;
  repliedAt: string | null;
  error: string | null;
  createdAt: string;
  triagedAt: string | null;
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v));

function rowOf(r: Record<string, unknown>): TicketRow {
  return {
    ticketId: r["ticket_id"] as string,
    source: r["source"] as TicketSource,
    userId: r["user_id"] as string,
    activityId: r["activity_id"] as string,
    content: r["content"] as string,
    category: r["category"] as TicketCategory,
    drawAt: iso(r["draw_at"]),
    drawAwardId: (r["draw_award_id"] as string | null) ?? null,
    reportedAt: iso(r["reported_at"])!,
    createdBy: (r["created_by"] as string | null) ?? null,
    status: r["status"] as TicketStatus,
    label: (r["label"] as TriageLabel | null) ?? null,
    signals: (r["signals"] as TriageSignals | null) ?? null,
    extract: (r["extract"] as TicketExtract | null) ?? null,
    runId: (r["run_id"] as string | null) ?? null,
    incidentKey: (r["incident_key"] as string | null) ?? null,
    reply: (r["reply"] as string | null) ?? null,
    repliedBy: (r["replied_by"] as string | null) ?? null,
    repliedAt: iso(r["replied_at"]),
    error: (r["error"] as string | null) ?? null,
    createdAt: iso(r["created_at"])!,
    triagedAt: iso(r["triaged_at"]),
  };
}

// 给抽取节点和 RCA 的工单全文
export const ticketTextOf = (t: Pick<TicketRow, "userId" | "activityId" | "content">) => `用户 ${t.userId} 在活动 ${t.activityId} 反馈：${t.content}`;

export class TicketRepo {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  // 按 ticketId 幂等：同一个用户一分钟内重复提交同样的内容只算一张
  async create(t: Pick<TicketRow, "ticketId" | "source" | "userId" | "activityId" | "content" | "category" | "drawAt" | "drawAwardId" | "reportedAt" | "createdBy">): Promise<{ ticket: TicketRow; deduplicated: boolean }> {
    const r = await this.pool.query(
      `INSERT INTO ticket (ticket_id, source, user_id, activity_id, content, category, draw_at, draw_award_id, reported_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (ticket_id) DO NOTHING RETURNING *`,
      [t.ticketId, t.source, t.userId, t.activityId, t.content, t.category, t.drawAt, t.drawAwardId, t.reportedAt, t.createdBy],
    );
    if (r.rows[0]) return { ticket: rowOf(r.rows[0]), deduplicated: false };
    return { ticket: (await this.get(t.ticketId))!, deduplicated: true };
  }

  async get(id: string): Promise<TicketRow | null> {
    const r = await this.pool.query("SELECT * FROM ticket WHERE ticket_id = $1", [id]);
    return r.rows[0] ? rowOf(r.rows[0]) : null;
  }

  async byRun(runId: string): Promise<TicketRow | null> {
    const r = await this.pool.query("SELECT * FROM ticket WHERE run_id = $1 LIMIT 1", [runId]);
    return r.rows[0] ? rowOf(r.rows[0]) : null;
  }

  async recent(q: { limit: number; label?: TriageLabel; source?: TicketSource }): Promise<TicketRow[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    if (q.label) {
      values.push(q.label);
      where.push(`label = $${values.length}`);
    }
    if (q.source) {
      values.push(q.source);
      where.push(`source = $${values.length}`);
    }
    values.push(q.limit);
    const r = await this.pool.query(`SELECT * FROM ticket ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT $${values.length}`, values);
    return r.rows.map(rowOf);
  }

  // 领走待分诊的工单（多个 worker 并发时 SKIP LOCKED）；领了 2 分钟没处理完的重新领
  async claim(owner: string, limit: number): Promise<TicketRow[]> {
    const r = await this.pool.query(
      `UPDATE ticket SET status = 'TRIAGING', claimed_by = $1, claimed_at = now()
        WHERE ticket_id IN (
          SELECT ticket_id FROM ticket
           WHERE status = 'NEW' OR (status = 'TRIAGING' AND claimed_at < now() - interval '2 minutes')
           ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [owner, limit],
    );
    return r.rows.map(rowOf);
  }

  async triaged(id: string, p: { status: TicketStatus; label: TriageLabel; signals: TriageSignals; extract: TicketExtract | null; runId?: string | null; incidentKey?: string | null; reply?: string | null }): Promise<void> {
    await this.pool.query(
      `UPDATE ticket SET status = $2, label = $3, signals = $4, extract = $5, run_id = COALESCE($6, run_id), incident_key = COALESCE($7, incident_key), reply = $8, triaged_at = now(), error = NULL
        WHERE ticket_id = $1`,
      [id, p.status, p.label, JSON.stringify(p.signals), p.extract ? JSON.stringify(p.extract) : null, p.runId ?? null, p.incidentKey ?? null, p.reply ?? null],
    );
  }

  // 人工队列：转人工的组员、分诊失败的工单、规则答疑没检索到条款（或没跑完）的工单，且还没有人工答复的
  async manualQueue(limit: number): Promise<TicketRow[]> {
    const r = await this.pool.query(
      `SELECT t.* FROM ticket t
        WHERE t.replied_at IS NULL AND (
              t.status = 'FAILED'
           OR EXISTS (SELECT 1 FROM incident_member m WHERE m.ticket_id = t.ticket_id AND m.status = 'MANUAL')
           OR (t.label = 'RULES_CONFUSED' AND EXISTS (
                 SELECT 1 FROM agent_run r WHERE r.run_id = t.run_id AND (r.status IN ('FAILED', 'CANCELLED') OR (r.status = 'DONE' AND r.report->>'mode' = 'NO_MATCH')))))
        ORDER BY t.created_at DESC LIMIT $1`,
      [limit],
    );
    return r.rows.map(rowOf);
  }

  // 人工答复：用户在"我的反馈"里看到的以它为准
  async manualReply(id: string, reply: string, by: string): Promise<TicketRow | null> {
    const r = await this.pool.query("UPDATE ticket SET reply = $2, replied_by = $3, replied_at = now(), status = 'ANSWERED', error = NULL WHERE ticket_id = $1 RETURNING *", [id, reply, by]);
    return r.rows[0] ? rowOf(r.rows[0]) : null;
  }

  async failed(id: string, error: string, final: boolean): Promise<void> {
    await this.pool.query("UPDATE ticket SET status = $2, error = $3, claimed_at = CASE WHEN $2 = 'TRIAGING' THEN claimed_at ELSE NULL END WHERE ticket_id = $1", [id, final ? "FAILED" : "TRIAGING", error.slice(0, 500)]);
  }
}
