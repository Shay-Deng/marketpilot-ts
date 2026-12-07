import type { IncidentView, OpinionClassification, OpinionLabel, OpinionTextIn } from "@marketpilot/contracts";
import type { BurstDecision, OpenIncident } from "@marketpilot/operators";
import type pg from "pg";
import type { Neighbor, SampleStore } from "./knn.js";

const vec = (v: number[]) => `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : null);

export class PgSampleStore implements SampleStore {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }
  async nearest(v: number[], embedModel: string, k: number): Promise<Neighbor[]> {
    const r = await this.pool.query<{ sample_id: string; label: OpinionLabel; text: string; sim: number }>(
      `SELECT sample_id, label, text, 1 - (embedding <=> $1::vector) AS sim
         FROM opinion_sample WHERE embed_model = $2
        ORDER BY embedding <=> $1::vector LIMIT $3`,
      [vec(v), embedModel, k],
    );
    return r.rows.map((x) => ({ sampleId: x.sample_id, label: x.label, text: x.text, sim: Number(x.sim) }));
  }
  async add(samples: Parameters<SampleStore["add"]>[0], embedModel: string): Promise<number> {
    let n = 0;
    for (const s of samples) {
      const r = await this.pool.query(
        `INSERT INTO opinion_sample (sample_id, embed_model, label, text, origin, embedding) VALUES ($1, $2, $3, $4, $5, $6::vector)
         ON CONFLICT (sample_id, embed_model) DO UPDATE SET label = EXCLUDED.label WHERE opinion_sample.label <> EXCLUDED.label`,
        [s.sampleId, embedModel, s.label, s.text, s.origin, vec(s.embedding)],
      );
      n += r.rowCount ?? 0;
    }
    return n;
  }
  async count(embedModel: string): Promise<number> {
    const r = await this.pool.query<{ n: string }>("SELECT count(*) AS n FROM opinion_sample WHERE embed_model = $1", [embedModel]);
    return Number(r.rows[0]?.n ?? 0);
  }
}

export interface OpinionTextRow {
  textId: string;
  source: string;
  activityId: string;
  userId: string;
  text: string;
  at: string;
  hasDraw: boolean;
  label: OpinionLabel | null;
  level: string;
  confidence: number;
  detail: string;
  suspicious: boolean;
  simLabel: string | null;
  simScenario: string | null;
  reviewedLabel: string | null;
  reviewedBy: string | null;
  classifiedAt: string;
}

const toText = (r: Record<string, unknown>): OpinionTextRow => ({
  textId: r["text_id"] as string,
  source: r["source"] as string,
  activityId: r["activity_id"] as string,
  userId: r["user_id"] as string,
  text: r["text"] as string,
  at: iso(r["at"])!,
  hasDraw: r["has_draw"] as boolean,
  label: (r["label"] as OpinionLabel | null) ?? null,
  level: r["level"] as string,
  confidence: Number(r["confidence"]),
  detail: r["detail"] as string,
  suspicious: r["suspicious"] as boolean,
  simLabel: (r["sim_label"] as string | null) ?? null,
  simScenario: (r["sim_scenario"] as string | null) ?? null,
  reviewedLabel: (r["reviewed_label"] as string | null) ?? null,
  reviewedBy: (r["reviewed_by"] as string | null) ?? null,
  classifiedAt: iso(r["classified_at"])!,
});

export class OpinionRepo {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  // 返回真正新插入的 textId（重投的消息不重复计）
  async insertTexts(rows: { t: OpinionTextIn; c: OpinionClassification }[]): Promise<Set<string>> {
    const fresh = new Set<string>();
    for (const { t, c } of rows) {
      const r = await this.pool.query(
        `INSERT INTO opinion_text (text_id, source, activity_id, user_id, text, at, has_draw, label, level, confidence, detail, suspicious, sim_label, sim_scenario)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (text_id) DO NOTHING RETURNING text_id`,
        [t.textId, t.source, t.activityId, t.userId, t.text, t.at, t.hasDraw, c.label, c.level, c.confidence, c.detail, c.suspicious, t.simLabel ?? null, t.simScenario ?? null],
      );
      if (r.rows[0]) fresh.add(t.textId);
    }
    return fresh;
  }

  async recent(o: { limit: number; pending?: boolean; activityId?: string; label?: string; scenario?: string }): Promise<OpinionTextRow[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.pending) where.push("level = 'NONE' AND reviewed_at IS NULL");
    if (o.activityId) where.push(`activity_id = $${args.push(o.activityId)}`);
    if (o.label) where.push(`label = $${args.push(o.label)}`);
    if (o.scenario) where.push(`sim_scenario = $${args.push(o.scenario)}`);
    const r = await this.pool.query(
      `SELECT * FROM opinion_text ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY classified_at DESC LIMIT $${args.push(o.limit)}`,
      args,
    );
    return r.rows.map(toText);
  }

  async get(textId: string): Promise<OpinionTextRow | null> {
    const r = await this.pool.query("SELECT * FROM opinion_text WHERE text_id = $1", [textId]);
    return r.rows[0] ? toText(r.rows[0]) : null;
  }

  async review(textId: string, label: OpinionLabel, by: string): Promise<OpinionTextRow | null> {
    const r = await this.pool.query("UPDATE opinion_text SET reviewed_label = $2, reviewed_by = $3, reviewed_at = now() WHERE text_id = $1 RETURNING *", [textId, label, by]);
    return r.rows[0] ? toText(r.rows[0]) : null;
  }

  // 最近 sinceMs 内各级各处理了多少条
  async levelStats(sinceMs: number): Promise<Record<string, number>> {
    const r = await this.pool.query<{ level: string; n: string }>("SELECT level, count(*) AS n FROM opinion_text WHERE classified_at > now() - make_interval(secs => $1::double precision / 1000) GROUP BY level", [sinceMs]);
    return Object.fromEntries(r.rows.map((x) => [x.level, Number(x.n)]));
  }

  // 代表用户：优先带了抽奖记录的反馈，其次最早的一条
  async representative(activityId: string, label: OpinionLabel, fromMs: number, toMs: number): Promise<OpinionTextRow | null> {
    const r = await this.pool.query(
      `SELECT * FROM opinion_text WHERE activity_id = $1 AND label = $2 AND at >= $3 AND at < $4
        ORDER BY has_draw DESC, (source = 'FEEDBACK') DESC, at ASC LIMIT 1`,
      [activityId, label, new Date(fromMs), new Date(toMs)],
    );
    return r.rows[0] ? toText(r.rows[0]) : null;
  }

  // affectedTotal：事件期间去重影响人数合计（跨分钟合并 HyperLogLog）
  async openIncident(i: { key: string; activityId: string; label: OpinionLabel; open: OpenIncident; decision: BurstDecision; affectedTotal: number; sampleTextId: string | null }): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO opinion_incident (incident_key, activity_id, label, status, started_at, alerted_at, last_burst_at, affected, peak_affected, rate, baseline, mode, decision, sample_text_id)
       VALUES ($1,$2,$3,'OPEN',$4,$5,$6,$7,$13,$8,$9,$10,$11,$12) ON CONFLICT (incident_key) DO NOTHING RETURNING incident_key`,
      [
        i.key,
        i.activityId,
        i.label,
        new Date(i.open.startMs),
        new Date(i.open.alertedMs),
        new Date(i.open.lastBurstMs),
        i.affectedTotal,
        i.decision.rate,
        i.decision.baseline,
        i.decision.mode,
        JSON.stringify(i.decision),
        i.sampleTextId,
        i.open.peakAffected,
      ],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async touchIncident(key: string, open: OpenIncident, decision: BurstDecision, affectedTotal: number): Promise<void> {
    await this.pool.query(
      "UPDATE opinion_incident SET last_burst_at = $2, peak_affected = GREATEST(peak_affected, $3), decision = $4, affected = GREATEST(affected, $5) WHERE incident_key = $1",
      [key, new Date(open.lastBurstMs), open.peakAffected, JSON.stringify(decision), affectedTotal],
    );
  }

  async closeIncident(key: string): Promise<void> {
    await this.pool.query("UPDATE opinion_incident SET status = 'CLOSED', closed_at = now() WHERE incident_key = $1 AND status = 'OPEN'", [key]);
  }

  async addIncidentRun(key: string, seq: number, runId: string): Promise<void> {
    await this.pool.query("INSERT INTO opinion_incident_run (incident_key, seq, run_id) VALUES ($1, $2, $3) ON CONFLICT (incident_key, seq) DO UPDATE SET run_id = EXCLUDED.run_id, at = now()", [key, seq, runId]);
  }

  async listIncidents(limit: number, activityId?: string): Promise<IncidentView[]> {
    const r = await this.pool.query(
      `SELECT i.*, coalesce(json_agg(json_build_object('runId', r.run_id, 'seq', r.seq, 'status', a.status, 'verdict', a.report->>'verdict') ORDER BY r.seq)
                  FILTER (WHERE r.run_id IS NOT NULL), '[]') AS runs
         FROM opinion_incident i
         LEFT JOIN opinion_incident_run r ON r.incident_key = i.incident_key
         LEFT JOIN agent_run a ON a.run_id = r.run_id
        ${activityId ? "WHERE i.activity_id = $2" : ""}
        GROUP BY i.incident_key ORDER BY i.alerted_at DESC LIMIT $1`,
      activityId ? [limit, activityId] : [limit],
    );
    return r.rows.map((x) => ({
      incidentKey: x.incident_key,
      activityId: x.activity_id,
      label: x.label,
      status: x.status,
      startedAt: iso(x.started_at)!,
      alertedAt: iso(x.alerted_at)!,
      lastBurstAt: iso(x.last_burst_at)!,
      closedAt: iso(x.closed_at),
      affected: x.affected,
      peakAffected: x.peak_affected,
      rate: x.rate === null ? null : Number(x.rate),
      baseline: x.baseline === null ? null : Number(x.baseline),
      mode: x.mode,
      rcaRuns: (x.runs as { runId: string; seq: number; status: string; verdict: string | null }[]).map((y) => ({
        runId: y.runId,
        reason: y.seq === 1 ? ("OPEN" as const) : ("DOUBLED" as const),
        status: y.status,
        verdict: y.verdict,
      })),
    }));
  }
}
