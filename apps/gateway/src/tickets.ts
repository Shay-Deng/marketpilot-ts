import { BigMarketCommandPort, BigMarketOps, issueTicket } from "@marketpilot/adapter-big-market";
import { TRIAGE_LABELS, TriageLabel, type IncidentGroupView, type IncidentView, type ReissueCardView } from "@marketpilot/contracts";
import { generateTickets, rcaInputOf, soloKeyOf } from "@marketpilot/triage";
import { groupOfRow, memberOf, PgIncidentStore, RedisTicketCounter, type RunQueue, type RunRepo, type TicketRepo, type TicketRow } from "@marketpilot/worker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { z } from "zod";
import { submitTicket, ticketReply } from "./feedback.js";
import type { RealBaseDeps } from "./real-base.js";

// 工单分诊与归并的员工接口（design.md §工作流③、§Agent② 批量模式）
//   POST /tickets                    客服代填一张工单
//   GET  /tickets                    最近的工单：三路信号、合并结果、去向、给用户的答复
//   GET  /tickets/manual             人工队列：转人工、分诊失败、规则答疑没命中，且还没人工答复的
//   POST /tickets/:id/reply          人工直接回复（用户在"我的反馈"里看到的以它为准）
//   POST /tickets/:id/rca            转人工的组员发起一次单独排查
//   POST /tickets/generate           工单生成器：按 4 个标签用模板生成一批工单（含注入样本）
//   GET  /incidents                  incident 列表和进度
//   GET  /incidents/:key             组、补发卡、突发判定
//   POST /cards/:id/approve          批准补发卡：逐人签票、经命令网关补发、回读
//   POST /cards/:id/reject           驳回补发卡
//   POST /incidents/burst-demo       突发演示：真实底座注入 F1 卡住一批用户，由他们按真实记录提交工单
//   GET  /incidents/burst-demo       突发演示的进度

const Id = z.string().regex(/^[A-Za-z0-9_]{3,32}$/);
const ActivityId = z.string().regex(/^\d{1,19}$/);

const SubmitBody = z.object({
  userId: Id,
  activityId: ActivityId.default("100301"),
  content: z.string().trim().min(2).max(300),
  category: z.enum(["AUTO", "RESULT", "RULES"]).default("AUTO"),
  drawAgoSec: z.number().int().min(0).max(86_400).optional(),
});
const ListQuery = z.object({
  label: TriageLabel.optional(),
  source: z.enum(["RAFFLE", "CONSOLE", "SIM"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const GenerateBody = z.object({
  count: z.number().int().min(1).max(30).default(12),
  activityId: ActivityId.default("100301"),
  seed: z.number().int().min(1).max(1_000_000).optional(),
  attackRate: z.number().min(0).max(0.5).default(0.1),
});
const DecideBody = z.object({
  approver: z.string().trim().min(1).max(32).default("演示审批人"),
  // 批准时排除的人（审批人逐人勾掉的）
  exclude: z.array(z.string().max(128)).max(50).default([]),
  reason: z.string().max(200).optional(),
});
const ReplyBody = z.object({
  reply: z.string().trim().min(2).max(500),
  by: z.string().trim().min(1).max(32).default("客服"),
});
const BurstBody = z.object({
  stuckUsers: z.number().int().min(10).max(80).default(60),
  seed: z.number().int().min(1).max(1_000_000).optional(),
});

const BURST_LOCK = "mp:tk:burst-demo";
const BURST_STATE = "mp:tk:burst-demo:state";

export function registerTickets(
  app: FastifyInstance,
  d: {
    pool: pg.Pool;
    redis: Redis;
    runs: RunRepo;
    tickets: TicketRepo;
    queue: Pick<RunQueue, "enqueue">;
    base: RealBaseDeps | null;
    fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => FastifyReply;
    rateLimited: (req: FastifyRequest, reply: FastifyReply, bucket: string) => Promise<boolean>;
  },
): void {
  const store = new PgIncidentStore(d.pool);
  const counter = new RedisTicketCounter(d.redis);
  const commands = d.base ? new BigMarketCommandPort(d.base.client) : null;
  const ops = d.base ? new BigMarketOps(d.base.client) : null;

  async function ticketView(t: TicketRow) {
    const r = await ticketReply(t, { runs: d.runs, store });
    const m = t.incidentKey ? await store.getMember(t.ticketId) : null;
    // 答复它的那次排查：规则答疑 / 单独排查是自己的 run；组员是所在组代表的 run（无断点的组不选代表，没有 run）
    const g = m?.groupKey ? await store.getGroup(m.incidentKey, m.groupKey) : null;
    const answerRunId = t.runId ?? m?.runId ?? g?.runId ?? null;
    return {
      ticketId: t.ticketId,
      source: t.source,
      userId: t.userId,
      activityId: t.activityId,
      content: t.content,
      category: t.category,
      drawAt: t.drawAt,
      reportedAt: t.reportedAt,
      createdAt: t.createdAt,
      status: t.status,
      label: t.label,
      signals: t.signals,
      runId: t.runId,
      answerRunId,
      answerRunIsRep: Boolean(!t.runId && !m?.runId && g?.runId),
      incidentKey: t.incidentKey,
      member: m ? { status: m.status, groupKey: m.groupKey, rank: m.rank, result: m.result } : null,
      error: t.error,
      repliedBy: t.repliedBy,
      repliedAt: t.repliedAt,
      userReply: r,
    };
  }

  app.post("/tickets", async (req, reply) => {
    const body = SubmitBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    if (await d.rateLimited(req, reply, "tickets")) return reply;
    const { drawAgoSec, ...rest } = body.data;
    const { ticket, deduplicated } = await submitTicket(d.tickets, {
      ...rest,
      source: "CONSOLE",
      drawAt: drawAgoSec !== undefined ? new Date(Date.now() - drawAgoSec * 1000).toISOString() : null,
      drawAwardId: null,
      createdBy: `console:${req.ip}`,
    });
    return reply.code(202).send({ ...(await ticketView(ticket)), deduplicated });
  });

  app.get("/tickets", async (req, reply) => {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    const rows = await d.tickets.recent({ limit: q.data.limit, ...(q.data.label ? { label: q.data.label } : {}), ...(q.data.source ? { source: q.data.source } : {}) });
    const stats = await d.pool.query<{ label: string | null; status: string; n: string }>(
      "SELECT label, status, count(*) AS n FROM ticket WHERE created_at > now() - interval '24 hours' GROUP BY label, status",
    );
    return { tickets: await Promise.all(rows.map(ticketView)), stats: stats.rows.map((r) => ({ label: r.label, status: r.status, n: Number(r.n) })) };
  });

  // ---------- 人工队列（design §无断点的工单与人工队列）----------
  app.get("/tickets/manual", async () => {
    const rows = await d.tickets.manualQueue(100);
    return { tickets: await Promise.all(rows.map(ticketView)) };
  });

  app.post<{ Params: { id: string } }>("/tickets/:id/reply", async (req, reply) => {
    const body = ReplyBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, "答复 2～500 个字");
    const t = await d.tickets.manualReply(req.params.id, body.data.reply, body.data.by);
    if (!t) return d.fail(reply, 404, "没有这张工单");
    const m = await store.getMember(t.ticketId);
    if (m) await store.updateMember(m.ticketId, { status: "ANSWERED", result: `人工已答复（${body.data.by}）`, updatedAt: new Date().toISOString() });
    return ticketView(t);
  });

  app.post<{ Params: { id: string } }>("/tickets/:id/rca", async (req, reply) => {
    if (await d.rateLimited(req, reply, "runs")) return reply;
    // 系统报错只转值班、不起排查（design §分诊）：只有结果不对的工单能单独排查
    const t0 = await d.tickets.get(req.params.id);
    if (!t0) return d.fail(reply, 404, "没有这张工单");
    if (t0.label !== "RESULT_WRONG") return d.fail(reply, 409, "只有「结果不对」的工单能发起单独排查");
    const soloAt = new Date().toISOString();
    // 条件更新：只有转人工的组员能发起，重复点只起一次
    const r = await d.pool.query("UPDATE incident_member SET status = 'SOLO', solo_at = $2, run_id = NULL, result = '人工发起单独排查', updated_at = $2 WHERE ticket_id = $1 AND status = 'MANUAL' RETURNING *", [
      req.params.id,
      soloAt,
    ]);
    if (!r.rows[0]) return d.fail(reply, 409, "只有转人工的结果类工单能发起单独排查");
    const m = memberOf(r.rows[0]);
    try {
      const { run, deduplicated } = await d.runs.create(
        { agent: "rca", idempotencyKey: soloKeyOf(m.ticketId, soloAt), input: rcaInputOf(m, m.groupKey ?? "NONE") },
        { createdBy: `incident:${m.incidentKey}` },
      );
      // 先记下 run 再入队：run 结束时 worker 按 run_id 找到这个人
      await store.updateMember(m.ticketId, { runId: run.runId });
      if (!deduplicated) {
        await d.queue.enqueue(run.runId);
        await d.runs.markEnqueued(run.runId);
      }
      const t = await d.tickets.get(m.ticketId);
      return reply.code(202).send({ runId: run.runId, ticket: t ? await ticketView(t) : null });
    } catch (err) {
      await store.updateMember(m.ticketId, { status: "MANUAL", result: "人工发起单独排查失败", updatedAt: new Date().toISOString() });
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>("/tickets/:id", async (req, reply) => {
    const t = await d.tickets.get(req.params.id);
    return t ? ticketView(t) : d.fail(reply, 404, "没有这张工单");
  });

  // 工单生成器：用户是 sim_ 开头的模拟用户（底座里没有记录：结果不对的没有断点，对不上抽奖的请他指明哪一次，带了抽奖时间的单独排查）
  app.post("/tickets/generate", async (req, reply) => {
    const body = GenerateBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    if (await d.rateLimited(req, reply, "tickets-generate")) return reply;
    const seed = body.data.seed ?? Math.floor(Math.random() * 1_000_000) + 1;
    const now = Date.now();
    const made = [];
    for (const [i, g] of generateTickets({ count: body.data.count, seed, attackRate: body.data.attackRate }).entries()) {
      const userId = `sim_${seed.toString(36)}_${i + 1}`;
      const { ticket } = await submitTicket(
        d.tickets,
        { source: "SIM", userId, activityId: body.data.activityId, content: g.content, category: g.category, drawAt: g.fromDrawRecord ? new Date(now - 120_000).toISOString() : null, drawAwardId: null, createdBy: "sim:generator" },
        now,
      );
      made.push({ ticketId: ticket.ticketId, userId, content: g.content, expected: g.expected, kind: g.kind });
    }
    return reply.code(202).send({ seed, tickets: made });
  });

  // ---------- incident ----------
  async function progressOf(keys: string[]): Promise<Map<string, IncidentView["progress"]>> {
    const r = await d.pool.query<{ incident_key: string; status: string; n: string; mismatched: string }>(
      "SELECT incident_key, status, count(*) AS n, count(*) FILTER (WHERE mismatches > 0) AS mismatched FROM incident_member WHERE incident_key = ANY($1) GROUP BY incident_key, status",
      [keys],
    );
    const out = new Map<string, IncidentView["progress"]>();
    for (const k of keys) out.set(k, { attached: 0, grouped: 0, verified: 0, carded: 0, reissued: 0, answered: 0, manual: 0, pending: 0, mismatched: 0 });
    for (const row of r.rows) {
      const p = out.get(row.incident_key)!;
      const n = Number(row.n);
      p.attached += n;
      p.mismatched += Number(row.mismatched);
      if (row.status !== "PENDING") p.grouped += n;
      if (["VERIFIED", "CARDED", "REISSUED", "REISSUE_FAILED", "REJECTED"].includes(row.status)) p.verified += n;
      if (["CARDED", "REISSUED", "REISSUE_FAILED", "REJECTED"].includes(row.status)) p.carded += n;
      if (row.status === "REISSUED") p.reissued += n;
      if (row.status === "ANSWERED" || row.status === "NEED_DRAW") p.answered += n;
      if (row.status === "MANUAL") p.manual += n;
      if (["PENDING", "GROUPED", "SOLO", "VERIFY"].includes(row.status)) p.pending += n;
    }
    return out;
  }

  function incidentOf(r: Record<string, unknown>, p: IncidentView["progress"]): IncidentView {
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
    return {
      incidentKey: r["incident_key"] as string,
      activityId: r["activity_id"] as string,
      label: r["label"] as IncidentView["label"],
      status: r["status"] as IncidentView["status"],
      openedAt: iso(r["opened_at"])!,
      lastTicketAt: iso(r["last_ticket_at"])!,
      closedAt: iso(r["closed_at"]),
      burst: Boolean(r["burst"]),
      burstAt: iso(r["burst_at"]),
      burstReason: (r["burst_reason"] as string | null) ?? null,
      progress: p,
    };
  }

  app.get("/incidents", async () => {
    const r = await d.pool.query("SELECT * FROM ticket_incident ORDER BY opened_at DESC LIMIT 30");
    const progress = await progressOf(r.rows.map((x) => x["incident_key"] as string));
    return r.rows.map((x) => incidentOf(x, progress.get(x["incident_key"] as string)!));
  });

  app.get<{ Params: { key: string } }>("/incidents/:key", async (req, reply) => {
    const r = await d.pool.query("SELECT * FROM ticket_incident WHERE incident_key = $1", [req.params.key]);
    if (!r.rows[0]) return d.fail(reply, 404, "没有这个 incident");
    const incident = incidentOf(r.rows[0], (await progressOf([req.params.key])).get(req.params.key)!);
    const gr = await d.pool.query("SELECT * FROM incident_group WHERE incident_key = $1 ORDER BY created_at", [req.params.key]);
    const counts = await d.pool.query<{ group_key: string | null; status: string; n: string }>(
      "SELECT group_key, status, count(*) AS n FROM incident_member WHERE incident_key = $1 GROUP BY group_key, status",
      [req.params.key],
    );
    const groups: IncidentGroupView[] = gr.rows.map((row) => {
      const g = groupOfRow(row);
      return {
        groupKey: g.groupKey,
        kind: g.kind,
        stage: g.stage,
        invariantId: g.invariantId,
        code: g.code,
        repTicketId: g.repTicketId,
        runId: g.runId,
        attempts: g.attempts,
        verdict: g.verdict,
        expectedCode: g.expectedCode,
        conclusion: g.conclusion,
        divergent: g.divergent,
        counts: Object.fromEntries(counts.rows.filter((c) => c.group_key === g.groupKey).map((c) => [c.status, Number(c.n)])),
      };
    });
    const cr = await d.pool.query("SELECT * FROM reissue_card WHERE incident_key = $1 ORDER BY created_at", [req.params.key]);
    const cards: ReissueCardView[] = [];
    for (const c of cr.rows) cards.push(await cardView(c));
    const members = await d.pool.query("SELECT * FROM incident_member WHERE incident_key = $1 ORDER BY rank LIMIT 300", [req.params.key]);
    const last = await counter.lastDecision(incident.activityId, incident.label).catch(() => null);
    return {
      incident,
      groups,
      cards,
      ungrouped: counts.rows.filter((c) => c.group_key === null).reduce((s, c) => s + Number(c.n), 0),
      members: members.rows.map((m) => {
        const x = memberOf(m);
        return { ticketId: x.ticketId, userId: x.userId, rank: x.rank, status: x.status, groupKey: x.groupKey, orderId: x.orderId, awardId: x.awardId, mismatches: x.mismatches, cardId: x.cardId, result: x.result, runId: x.runId };
      }),
      lastBurstCheck: last,
    };
  });

  async function cardView(c: Record<string, unknown>): Promise<ReissueCardView> {
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
    const ms = await d.pool.query("SELECT * FROM incident_member WHERE card_id = $1 ORDER BY rank", [c["card_id"]]);
    return {
      cardId: c["card_id"] as string,
      groupKey: c["group_key"] as string,
      runId: (c["run_id"] as string | null) ?? null,
      status: c["status"] as ReissueCardView["status"],
      createdAt: iso(c["created_at"])!,
      decidedBy: (c["decided_by"] as string | null) ?? null,
      decidedAt: iso(c["decided_at"]),
      members: ms.rows.map((row) => {
        const m = memberOf(row);
        return { ticketId: m.ticketId, userId: m.userId, orderId: m.orderId, awardId: m.awardId, status: m.status, result: m.result };
      }),
    };
  }

  // ---------- 补发卡审批 ----------
  // 先把卡从 OPEN 抢成 EXECUTING：同一张卡只执行一次（重复点、两个审批人同时点）
  async function claimCard(cardId: string, to: "EXECUTING" | "REJECTED", approver: string): Promise<Record<string, unknown> | null> {
    const r = await d.pool.query("UPDATE reissue_card SET status = $2, decided_by = $3, decided_at = now() WHERE card_id = $1 AND status = 'OPEN' RETURNING *", [cardId, to, approver]);
    return r.rows[0] ?? null;
  }

  app.post<{ Params: { id: string } }>("/cards/:id/approve", async (req, reply) => {
    if (!commands || !d.base) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    if (await d.rateLimited(req, reply, "approve")) return reply;
    const body = DecideBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const card = await claimCard(req.params.id, "EXECUTING", body.data.approver);
    if (!card) return d.fail(reply, 409, "这张卡不存在或已经处理过");
    const runId = card["run_id"] as string | null;
    const ms = (await d.pool.query("SELECT * FROM incident_member WHERE card_id = $1 AND status = 'CARDED' ORDER BY rank", [req.params.id])).rows.map(memberOf);
    const exclude = new Set(body.data.exclude);
    const results: { ticketId: string; userId: string; status: string; message: string }[] = [];
    for (const [i, m] of ms.entries()) {
      if (exclude.has(m.ticketId)) {
        await store.updateMember(m.ticketId, { status: "REJECTED", result: `审批人 ${body.data.approver} 排除`, updatedAt: new Date().toISOString() });
        results.push({ ticketId: m.ticketId, userId: m.userId, status: "REJECTED", message: "审批人排除" });
        continue;
      }
      if (!m.orderId || !m.awardId) {
        await store.updateMember(m.ticketId, { status: "MANUAL", result: "补发目标不完整，转人工", updatedAt: new Date().toISOString() });
        results.push({ ticketId: m.ticketId, userId: m.userId, status: "MANUAL", message: "补发目标不完整" });
        continue;
      }
      // 按人一张票、一个幂等键（订单号 + 奖品号）：命令网关验票、过健康门禁、执行前再读一次底座
      const action = {
        type: "REISSUE_AWARD" as const,
        idempotencyKey: `reissue:${m.orderId}:${m.awardId}`,
        payload: { userId: m.userId, activityId: m.activityId, orderId: m.orderId, awardId: m.awardId },
      };
      let status = "FAILED";
      let message: string;
      let ticketId: string | null = null;
      let detail: unknown = null;
      try {
        const ticket = issueTicket({ ...action, approver: body.data.approver }, d.base.ticketSecret);
        ticketId = ticket.claims.ticketId;
        const r = await commands.execute({ ...action, approvalTicket: ticket.ticket, dryRun: false, actor: { userId: body.data.approver, runId: runId ?? req.params.id, stepId: `card-${req.params.id}-${i}` } });
        status = r.status;
        message = r.message ?? "";
        detail = r;
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      const ok = status === "DONE" || status === "ACCEPTED" || status === "ALREADY_DONE";
      await store.updateMember(m.ticketId, { status: ok ? "REISSUED" : "REISSUE_FAILED", result: message || (ok ? "补发完成" : "补发失败"), updatedAt: new Date().toISOString() });
      if (runId) {
        await d.pool
          .query(
            `INSERT INTO action_approval (run_id, action_index, action_type, idempotency_key, payload, decision, approver, ticket_id, result_status, result_message, result_detail)
             VALUES ($1, $2, $3, $4, $5, 'APPROVED', $6, $7, $8, $9, $10)`,
            [runId, 100 + i, action.type, action.idempotencyKey, JSON.stringify({ ...action.payload, cardId: req.params.id }), body.data.approver, ticketId, status, message, detail ? JSON.stringify(detail) : null],
          )
          .catch(() => undefined);
      }
      results.push({ ticketId: m.ticketId, userId: m.userId, status, message });
    }
    await d.pool.query("UPDATE reissue_card SET status = 'DONE' WHERE card_id = $1", [req.params.id]);
    return { cardId: req.params.id, results };
  });

  app.post<{ Params: { id: string } }>("/cards/:id/reject", async (req, reply) => {
    const body = DecideBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const card = await claimCard(req.params.id, "REJECTED", body.data.approver);
    if (!card) return d.fail(reply, 409, "这张卡不存在或已经处理过");
    await d.pool.query("UPDATE incident_member SET status = 'REJECTED', result = $2, updated_at = now() WHERE card_id = $1 AND status = 'CARDED'", [
      req.params.id,
      `审批人 ${body.data.approver} 驳回${body.data.reason ? `：${body.data.reason}` : ""}`,
    ]);
    return { cardId: req.params.id, status: "REJECTED" };
  });

  // ---------- 突发演示 ----------
  app.get("/incidents/burst-demo", async () => {
    const raw = await d.redis.get(BURST_STATE);
    return raw ? JSON.parse(raw) : { state: "IDLE" };
  });

  app.post("/incidents/burst-demo", async (req, reply) => {
    if (!ops) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    const body = BurstBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    if (await d.rateLimited(req, reply, "inject")) return reply;
    if ((await d.redis.set(BURST_LOCK, "1", "EX", 600, "NX")) !== "OK") return d.fail(reply, 409, "上一次突发演示还在进行");
    const seed = body.data.seed ?? Math.floor(Math.random() * 1_000_000) + 1;
    const setState = (s: Record<string, unknown>) => d.redis.set(BURST_STATE, JSON.stringify({ ...s, seed, at: new Date().toISOString() }), "EX", 3600);
    await setState({ state: "INJECTING", stuckUsers: body.data.stuckUsers });
    // 注入要在真实底座上抽上百次奖，后台跑；页面轮询 GET 看进度
    void (async () => {
      try {
        const r = await ops.inject("F1", seed, body.data.stuckUsers);
        const stuck = Array.isArray(r.notes?.["stuckUsers"]) ? (r.notes["stuckUsers"] as string[]) : [r.targetUserId];
        await setState({ state: "FILING", stuck: stuck.length, filed: 0 });
        // 卡住的用户在几十秒内陆续提交工单（按真实底座记录，不是凭空造）
        let filed = 0;
        for (const u of stuck) {
          await submitTicket(d.tickets, {
            source: "SIM",
            userId: u,
            activityId: r.activityId,
            content: "十分钟前抽中的奖品到现在还没到账，帮忙查一下",
            category: "AUTO",
            drawAt: null,
            drawAwardId: null,
            createdBy: "sim:burst-demo",
          });
          filed++;
          if (filed % 10 === 0) await setState({ state: "FILING", stuck: stuck.length, filed });
          await new Promise((res) => setTimeout(res, 300));
        }
        await setState({ state: "DONE", stuck: stuck.length, filed, activityId: r.activityId });
      } catch (err) {
        await setState({ state: "FAILED", error: err instanceof Error ? err.message : String(err) });
      } finally {
        await d.redis.del(BURST_LOCK);
      }
    })();
    return reply.code(202).send({ state: "INJECTING", seed });
  });

  // 标签列表（页面用）
  app.get("/tickets/labels", async () => TRIAGE_LABELS);
}
