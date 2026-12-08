import type { GroupConclusion, GroupKind, MemberStatus, TriageLabel } from "@marketpilot/contracts";
import type { CardRow, GroupRow, IncidentRow, IncidentStore, MemberRow, ProbCheckVerdict } from "@marketpilot/triage";
import type pg from "pg";

// 归并存储的 Postgres 实现（design.md §核心表 ticket_incident / incident_member）：
//   incident、成员（也是后台核对队列）、组、补发卡都在 Postgres，worker 重启不丢

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));

function incidentOf(r: Record<string, unknown>): IncidentRow {
  return {
    incidentKey: r["incident_key"] as string,
    activityId: r["activity_id"] as string,
    label: r["label"] as TriageLabel,
    status: r["status"] as "OPEN" | "CLOSED",
    openedAt: iso(r["opened_at"]),
    lastTicketAt: iso(r["last_ticket_at"]),
    closedAt: isoOrNull(r["closed_at"]),
    burst: r["burst"] as boolean,
    burstAt: isoOrNull(r["burst_at"]),
    burstReason: (r["burst_reason"] as string | null) ?? null,
    probCheck: (r["prob_check"] as ProbCheckVerdict | null) ?? null,
    probCheckAt: isoOrNull(r["prob_check_at"]),
    probCheckDetail: (r["prob_check_detail"] as string | null) ?? null,
  };
}

export function memberOf(r: Record<string, unknown>): MemberRow {
  return {
    incidentKey: r["incident_key"] as string,
    ticketId: r["ticket_id"] as string,
    userId: r["user_id"] as string,
    activityId: r["activity_id"] as string,
    rank: r["rank"] as number,
    status: r["status"] as MemberStatus,
    groupKey: (r["group_key"] as string | null) ?? null,
    kind: (r["kind"] as GroupKind | null) ?? null,
    orderId: (r["order_id"] as string | null) ?? null,
    awardId: (r["award_id"] as string | null) ?? null,
    ticketText: r["ticket_text"] as string,
    claim: r["claim"] as string,
    reportedAt: iso(r["reported_at"]),
    drawAt: isoOrNull(r["draw_at"]),
    drawAwardId: (r["draw_award_id"] as string | null) ?? null,
    mismatches: r["mismatches"] as number,
    cardId: (r["card_id"] as string | null) ?? null,
    result: (r["result"] as string | null) ?? null,
    runId: (r["run_id"] as string | null) ?? null,
    soloAt: isoOrNull(r["solo_at"]),
    expectedCode: (r["expected_code"] as string | null) ?? null,
    updatedAt: iso(r["updated_at"]),
  };
}

export function groupOfRow(r: Record<string, unknown>): GroupRow {
  return {
    incidentKey: r["incident_key"] as string,
    groupKey: r["group_key"] as string,
    kind: r["kind"] as GroupKind,
    stage: (r["stage"] as string | null) ?? null,
    invariantId: (r["invariant_id"] as string | null) ?? null,
    code: (r["code"] as string | null) ?? null,
    repTicketId: (r["rep_ticket_id"] as string | null) ?? null,
    runId: (r["run_id"] as string | null) ?? null,
    attempts: r["attempts"] as number,
    verdict: (r["verdict"] as string | null) ?? null,
    expectedCode: (r["expected_code"] as string | null) ?? null,
    conclusion: (r["conclusion"] as GroupConclusion | null) ?? null,
    divergent: r["divergent"] as boolean,
    createdAt: iso(r["created_at"]),
  };
}

// camelCase 字段 → 列名（只有这里列出的字段能被 patch 更新）
const MEMBER_COLS: Record<string, string> = {
  userId: "user_id",
  activityId: "activity_id",
  status: "status",
  groupKey: "group_key",
  kind: "kind",
  orderId: "order_id",
  awardId: "award_id",
  ticketText: "ticket_text",
  claim: "claim",
  reportedAt: "reported_at",
  drawAt: "draw_at",
  drawAwardId: "draw_award_id",
  mismatches: "mismatches",
  cardId: "card_id",
  result: "result",
  runId: "run_id",
  soloAt: "solo_at",
  expectedCode: "expected_code",
  updatedAt: "updated_at",
};
const GROUP_COLS: Record<string, string> = {
  kind: "kind",
  stage: "stage",
  invariantId: "invariant_id",
  code: "code",
  repTicketId: "rep_ticket_id",
  runId: "run_id",
  attempts: "attempts",
  verdict: "verdict",
  expectedCode: "expected_code",
  conclusion: "conclusion",
  divergent: "divergent",
};

function setClause(patch: Record<string, unknown>, cols: Record<string, string>, start: number): { sql: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const col = cols[k];
    if (!col || v === undefined) continue;
    values.push(v);
    parts.push(`${col} = $${start + values.length - 1}`);
  }
  return { sql: parts.join(", "), values };
}

export class PgIncidentStore implements IncidentStore {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async openIncidentFor(activityId: string, label: TriageLabel, quietSince: string) {
    const r = await this.pool.query("SELECT * FROM ticket_incident WHERE activity_id = $1 AND label = $2 AND status = 'OPEN' AND last_ticket_at >= $3", [activityId, label, quietSince]);
    return r.rows[0] ? incidentOf(r.rows[0]) : null;
  }

  async insertIncident(row: IncidentRow) {
    const r = await this.pool.query(
      `INSERT INTO ticket_incident (incident_key, activity_id, label, status, opened_at, last_ticket_at) VALUES ($1, $2, $3, 'OPEN', $4, $5)
       ON CONFLICT DO NOTHING RETURNING *`,
      [row.incidentKey, row.activityId, row.label, row.openedAt, row.lastTicketAt],
    );
    if (r.rows[0]) return incidentOf(r.rows[0]);
    // 并发开了同一个（或同一 (活动, 标签) 已有进行中的）：用已有的
    const had = await this.pool.query("SELECT * FROM ticket_incident WHERE incident_key = $1 OR (activity_id = $2 AND label = $3 AND status = 'OPEN') ORDER BY opened_at DESC LIMIT 1", [
      row.incidentKey,
      row.activityId,
      row.label,
    ]);
    return incidentOf(had.rows[0]);
  }

  async touchIncident(key: string, at: string) {
    await this.pool.query("UPDATE ticket_incident SET last_ticket_at = GREATEST(last_ticket_at, $2) WHERE incident_key = $1", [key, at]);
  }

  async getIncident(key: string) {
    const r = await this.pool.query("SELECT * FROM ticket_incident WHERE incident_key = $1", [key]);
    return r.rows[0] ? incidentOf(r.rows[0]) : null;
  }

  async closeQuietIncidents(quietSince: string, at: string) {
    const r = await this.pool.query<{ incident_key: string }>("UPDATE ticket_incident SET status = 'CLOSED', closed_at = $2 WHERE status = 'OPEN' AND last_ticket_at < $1 RETURNING incident_key", [quietSince, at]);
    return r.rows.map((x) => x.incident_key);
  }

  async markBurst(key: string, at: string, reason: string) {
    await this.pool.query("UPDATE ticket_incident SET burst = true, burst_at = $2, burst_reason = $3 WHERE incident_key = $1 AND NOT burst", [key, at, reason]);
  }  async markProbCheck(key: string, at: string, verdict: ProbCheckVerdict, detail: string) {
    await this.pool.query("UPDATE ticket_incident SET prob_check = $2, prob_check_at = $3, prob_check_detail = $4 WHERE incident_key = $1", [key, verdict, at, detail]);
  }


  // rank 按挂靠顺序分配：锁住 incident 这一行再取下一个序号
  async addMember(m: Omit<MemberRow, "rank">) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const had = await c.query("SELECT * FROM incident_member WHERE ticket_id = $1", [m.ticketId]);
      if (had.rows[0]) {
        await c.query("COMMIT");
        return memberOf(had.rows[0]);
      }
      await c.query("SELECT 1 FROM ticket_incident WHERE incident_key = $1 FOR UPDATE", [m.incidentKey]);
      const r = await c.query(
        `INSERT INTO incident_member (ticket_id, incident_key, user_id, activity_id, rank, status, group_key, kind, order_id, award_id, ticket_text, claim,
                                      reported_at, draw_at, draw_award_id, mismatches, card_id, result, updated_at)
         SELECT $1, $2, $3, $4, COALESCE(max(rank), 0) + 1, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18
           FROM incident_member WHERE incident_key = $2
         RETURNING *`,
        [
          m.ticketId,
          m.incidentKey,
          m.userId,
          m.activityId,
          m.status,
          m.groupKey,
          m.kind,
          m.orderId,
          m.awardId,
          m.ticketText,
          m.claim,
          m.reportedAt,
          m.drawAt,
          m.drawAwardId,
          m.mismatches,
          m.cardId,
          m.result,
          m.updatedAt,
        ],
      );
      await c.query("COMMIT");
      return memberOf(r.rows[0]);
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async getMember(id: string) {
    const r = await this.pool.query("SELECT * FROM incident_member WHERE ticket_id = $1", [id]);
    return r.rows[0] ? memberOf(r.rows[0]) : null;
  }

  async updateMember(id: string, patch: Partial<MemberRow>) {
    const s = setClause(patch, MEMBER_COLS, 2);
    if (!s.sql) return;
    await this.pool.query(`UPDATE incident_member SET ${s.sql} WHERE ticket_id = $1`, [id, ...s.values]);
  }

  async membersOf(key: string, q: { groupKey?: string; statuses?: MemberStatus[]; uncarded?: boolean } = {}) {
    const where = ["incident_key = $1"];
    const values: unknown[] = [key];
    if (q.groupKey !== undefined) {
      values.push(q.groupKey);
      where.push(`group_key = $${values.length}`);
    }
    if (q.statuses) {
      values.push(q.statuses);
      where.push(`status = ANY($${values.length})`);
    }
    if (q.uncarded) where.push("card_id IS NULL");
    const r = await this.pool.query(`SELECT * FROM incident_member WHERE ${where.join(" AND ")} ORDER BY rank`, values);
    return r.rows.map(memberOf);
  }

  async dueMembers(q: { statuses: MemberStatus[]; minRank: number; maxRank: number; limit: number }) {
    const r = await this.pool.query("SELECT * FROM incident_member WHERE status = ANY($1) AND rank BETWEEN $2 AND $3 ORDER BY rank, updated_at LIMIT $4", [
      q.statuses,
      q.minRank,
      Math.min(q.maxRank, 2_000_000_000),
      q.limit,
    ]);
    return r.rows.map(memberOf);
  }

  async ensureGroup(row: GroupRow) {
    await this.pool.query(
      `INSERT INTO incident_group (incident_key, group_key, kind, stage, invariant_id, code, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [row.incidentKey, row.groupKey, row.kind, row.stage, row.invariantId, row.code, row.createdAt],
    );
    return (await this.getGroup(row.incidentKey, row.groupKey))!;
  }

  async getGroup(i: string, g: string) {
    const r = await this.pool.query("SELECT * FROM incident_group WHERE incident_key = $1 AND group_key = $2", [i, g]);
    return r.rows[0] ? groupOfRow(r.rows[0]) : null;
  }

  // 抢占代表：条件更新，没有代表、也没有结论时才抢得到（design §不重复触发）
  async claimGroup(i: string, g: string, rep: string) {
    const r = await this.pool.query("UPDATE incident_group SET rep_ticket_id = $3 WHERE incident_key = $1 AND group_key = $2 AND rep_ticket_id IS NULL AND conclusion IS NULL", [i, g, rep]);
    return r.rowCount === 1;
  }

  async updateGroup(i: string, g: string, patch: Partial<GroupRow>) {
    const s = setClause(patch, GROUP_COLS, 3);
    if (!s.sql) return;
    await this.pool.query(`UPDATE incident_group SET ${s.sql} WHERE incident_key = $1 AND group_key = $2`, [i, g, ...s.values]);
  }

  async memberByRun(runId: string) {
    const r = await this.pool.query("SELECT * FROM incident_member WHERE run_id = $1", [runId]);
    return r.rows[0] ? memberOf(r.rows[0]) : null;
  }

  async countSolo(key: string, since: string) {
    const r = await this.pool.query<{ n: string }>("SELECT count(*) AS n FROM incident_member WHERE incident_key = $1 AND solo_at >= $2", [key, since]);
    return Number(r.rows[0]!.n);
  }

  async groupByRun(runId: string) {
    const r = await this.pool.query("SELECT * FROM incident_group WHERE run_id = $1", [runId]);
    return r.rows[0] ? groupOfRow(r.rows[0]) : null;
  }

  async groupsWithVerified() {
    const r = await this.pool.query(
      `SELECT g.* FROM incident_group g WHERE EXISTS (SELECT 1 FROM incident_member m WHERE m.incident_key = g.incident_key AND m.group_key = g.group_key AND m.status = 'VERIFIED' AND m.card_id IS NULL)`,
    );
    return r.rows.map(groupOfRow);
  }

  async createCard(card: CardRow, ids: string[]) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("INSERT INTO reissue_card (card_id, incident_key, group_key, run_id, status, created_at) VALUES ($1, $2, $3, $4, 'OPEN', $5) ON CONFLICT DO NOTHING", [
        card.cardId,
        card.incidentKey,
        card.groupKey,
        card.runId,
        card.createdAt,
      ]);
      await c.query("UPDATE incident_member SET status = 'CARDED', card_id = $1, updated_at = now() WHERE ticket_id = ANY($2) AND status = 'VERIFIED' AND card_id IS NULL", [card.cardId, ids]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }
}
