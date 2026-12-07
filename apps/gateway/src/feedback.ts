import { createHash } from "node:crypto";
import { FaqReport, type TicketCategory, type TicketSource } from "@marketpilot/contracts";
import { memberReply, MANUAL_REPLY, type ReplyState } from "@marketpilot/triage";
import { PgIncidentStore, type RunRepo, type RunRow, type TicketRepo, type TicketRow } from "@marketpilot/worker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModelLedger } from "@marketpilot/worker";
import type pg from "pg";
import { z } from "zod";

// 底座抽奖页的用户反馈（普通用户权限就能用）：
//   用户填反馈 → 落一张工单 → worker 入口分诊（design.md §工作流③）：
//     结果不对 → 挂 incident、按组排查、按人核对补发；系统报错 → 转值班；规则看不懂 → 规则答疑；无关 → 模板答复
//   用户这边只看得到处理状态和「给用户的答复」；排查过程、证据、处置建议只在员工的排查台里看
// 答复全部由代码按结论生成，不让模型直接对用户说话

export const RAFFLE_PREFIX = "raffle:";

const FeedbackBody = z.object({
  userId: z.string().regex(/^[A-Za-z0-9_]{3,32}$/),
  activityId: z
    .string()
    .regex(/^\d{1,19}$/)
    .default("100301"),
  content: z.string().trim().min(2).max(300),
  // 从抽奖记录点进来时带上：这次抽奖是多少秒之前。用相对时间，不受用户电脑时钟不准的影响
  drawAgoSec: z.number().int().min(0).max(86_400).optional(),
  // 这次抽奖页面上显示的奖品
  drawAwardId: z
    .string()
    .regex(/^\d{1,19}$/)
    .optional(),
  // 这条抽奖记录的引用（页面记下的抽奖时刻，毫秒）：同一次抽奖只算一张工单（design §无断点的工单与人工队列）
  drawRef: z.number().int().positive().max(9_999_999_999_999).optional(),
  // 反馈类型：用户在页面上选；不选（AUTO）时没有"类别"这一路信号
  category: z.enum(["AUTO", "RESULT", "RULES"]).default("AUTO"),
});

const FeedbackQuery = z.object({
  userId: z.string().regex(/^[A-Za-z0-9_]{3,32}$/),
});

export type FeedbackState = ReplyState;

export interface FeedbackView {
  feedbackId: string;
  createdAt: string;
  content: string;
  // RESULT：按结果核对（结果不对、系统报错、无关）；RULES：规则答疑
  kind: "RESULT" | "RULES";
  state: FeedbackState;
  reply: string;
  // 规则答疑引用的条款（第几条、标题），页面上跟在答复后面
  citations?: { title: string }[];
  // 针对的是哪一次抽奖（从抽奖记录点进来的才有）
  drawAt: string | null;
  drawAwardId: string | null;
}

// 工单号：带了抽奖记录引用的，同一个用户同一次抽奖只算一张；
//   没带的，同一个用户一分钟内重复提交同样的内容只算一张
export function ticketIdOf(userId: string, content: string, atMs: number, draw?: { activityId: string; ref: number }): string {
  const key = draw ? `${userId}|draw|${draw.activityId}|${draw.ref}` : `${userId}|${content}|${Math.floor(atMs / 60_000)}`;
  return `tk_${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

// 条款标题"活动 100301 规则 第3条 奖品与概率" → "第3条 奖品与概率"
function clauseTitle(t: string): string {
  return t.replace(/^活动 \S+ 规则 /, "");
}

// 规则答疑的答复：模型答复过了引用校验才用，否则是条款原文；都没有就转人工
export function faqReply(run: Pick<RunRow, "status" | "report">): { state: FeedbackState; reply: string; citations?: { title: string }[] } {
  if (!["DONE", "FAILED", "CANCELLED"].includes(run.status)) return { state: "PROCESSING", reply: "已收到你的问题，正在查这场活动的规则，一般几秒内给你答复。" };
  const parsed = FaqReport.safeParse(run.report);
  if (run.status !== "DONE" || !parsed.success || parsed.data.mode === "NO_MATCH")
    return { state: "MANUAL", reply: "这个问题在活动规则里没有找到明确的说明，已转人工客服，答复会显示在这里。" };
  const r = parsed.data;
  return { state: "ANSWERED", reply: r.answer, citations: r.citations.map((c) => ({ title: clauseTitle(c.title) })) };
}

// 一张工单给用户的答复：按分诊去向从对应的地方读
export async function ticketReply(
  t: TicketRow,
  d: { runs: Pick<RunRepo, "get">; store: PgIncidentStore },
): Promise<{ state: FeedbackState; reply: string; citations?: { title: string }[] }> {
  // 人工答复（或分诊时就定下的答复）优先
  if (t.reply) return { state: "ANSWERED", reply: t.reply };
  if (t.status === "NEW" || t.status === "TRIAGING") return { state: "PROCESSING", reply: "已收到你的反馈，正在核对这次抽奖的全过程，一般一分钟内给你答复。" };
  if (t.status === "FAILED") return { state: "MANUAL", reply: MANUAL_REPLY };
  if (t.label === "RULES_CONFUSED" && t.runId) {
    const run = await d.runs.get(t.runId);
    return run ? faqReply(run) : { state: "MANUAL", reply: MANUAL_REPLY };
  }
  const m = await d.store.getMember(t.ticketId);
  if (!m) return { state: "PROCESSING", reply: "已收到你的反馈，正在核对这次抽奖的全过程，一般一分钟内给你答复。" };
  // 无断点的组员单独排查：按他自己的结果答复，不看组
  const g = m.groupKey && m.kind !== "NONE" ? await d.store.getGroup(m.incidentKey, m.groupKey) : null;
  return memberReply({ status: m.status, conclusion: g?.conclusion ?? null, expectedCode: m.expectedCode ?? g?.expectedCode ?? null, result: m.result, grouped: m.rank > 1 });
}

export interface TicketDraft {
  source: TicketSource;
  userId: string;
  activityId: string;
  content: string;
  category: TicketCategory;
  drawAt: string | null;
  drawAwardId: string | null;
  createdBy: string;
  // 抽奖记录引用：同一次抽奖只算一张工单
  drawRef?: number;
}

export async function submitTicket(tickets: TicketRepo, t: TicketDraft, nowMs = Date.now()): Promise<{ ticket: TicketRow; deduplicated: boolean }> {
  const { drawRef, ...rest } = t;
  const ticketId = ticketIdOf(t.userId, t.content, nowMs, drawRef !== undefined ? { activityId: t.activityId, ref: drawRef } : undefined);
  return tickets.create({ ...rest, ticketId, reportedAt: new Date(nowMs).toISOString() });
}

export function registerFeedback(
  app: FastifyInstance,
  d: {
    pool: pg.Pool;
    runs: RunRepo;
    tickets: TicketRepo;
    ledger: ModelLedger;
    fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => FastifyReply;
    rateLimited: (req: FastifyRequest, reply: FastifyReply, bucket: string) => Promise<boolean>;
  },
): void {
  const store = new PgIncidentStore(d.pool);

  async function view(t: TicketRow): Promise<FeedbackView> {
    return {
      feedbackId: t.ticketId,
      createdAt: t.createdAt,
      content: t.content,
      // 还没分诊时按用户选的类别显示
      kind: t.label ? (t.label === "RULES_CONFUSED" ? "RULES" : "RESULT") : t.category === "RULES" ? "RULES" : "RESULT",
      ...(await ticketReply(t, { runs: d.runs, store })),
      drawAt: t.drawAt,
      drawAwardId: t.drawAwardId,
    };
  }

  app.post("/raffle/feedback", async (req, reply) => {
    const body = FeedbackBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, "反馈内容 2～300 个字");
    if (await d.ledger.exhausted()) return d.fail(reply, 429, "今天的反馈处理额度用完了，请明天再试");
    if (await d.rateLimited(req, reply, "feedback")) return reply;
    const { userId, activityId, content, drawAgoSec, drawAwardId, drawRef, category } = body.data;
    const { ticket, deduplicated } = await submitTicket(d.tickets, {
      source: "RAFFLE",
      userId,
      activityId,
      content,
      category,
      drawAt: drawAgoSec !== undefined ? new Date(Date.now() - drawAgoSec * 1000).toISOString() : null,
      drawAwardId: drawAgoSec !== undefined ? (drawAwardId ?? null) : null,
      createdBy: RAFFLE_PREFIX + userId,
      ...(drawAgoSec !== undefined && drawRef !== undefined ? { drawRef } : {}),
    });
    // 同一次抽奖已经反馈过：返回原来那张，页面提示"已经反馈过了"
    if (deduplicated && ticket.createdBy !== RAFFLE_PREFIX + userId) return d.fail(reply, 409, "这条反馈已经提交过");
    return reply.code(202).send({ ...(await view(ticket)), deduplicated });
  });

  // 只能查自己提交的反馈：反馈编号不可猜，同时核对提交人
  app.get<{ Params: { id: string } }>("/raffle/feedback/:id", async (req, reply) => {
    const q = FeedbackQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, "缺少用户 ID");
    const t = await d.tickets.get(req.params.id);
    if (!t || t.createdBy !== RAFFLE_PREFIX + q.data.userId) return d.fail(reply, 404, "没有这条反馈");
    return view(t);
  });

  // 员工看的工单原文（排查台用）：用户的原话、针对的是哪一次抽奖、分诊结果、回给用户的答复
  // 不在 /raffle 下，普通用户权限会被 onRequest 挡成 403
  app.get<{ Params: { id: string } }>("/runs/:id/ticket", async (req, reply) => {
    const run = await d.runs.get(req.params.id);
    if (!run) return d.fail(reply, 404, "run 不存在");
    // 这次排查服务了几张工单：组代表的排查算全组，单独排查算他自己，规则答疑算发起它的那张
    const served = await d.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM (
         SELECT m.ticket_id FROM incident_member m JOIN incident_group g ON g.incident_key = m.incident_key AND g.group_key = m.group_key
          WHERE g.run_id = $1 AND g.kind <> 'NONE'
         UNION SELECT ticket_id FROM incident_member WHERE run_id = $1
         UNION SELECT ticket_id FROM ticket WHERE run_id = $1) x`,
      [run.runId],
    );
    const servedTickets = Number(served.rows[0]?.n ?? 0);
    const t = (run.input.ticketId ? await d.tickets.get(run.input.ticketId) : null) ?? (await d.tickets.byRun(run.runId));
    if (!t) {
      return {
        source: "console",
        createdAt: run.createdAt,
        userId: run.input.userId ?? null,
        activityId: run.input.activityId ?? null,
        content: run.input.ticketText,
        drawAt: run.input.drawAt ?? null,
        drawAwardId: run.input.drawAwardId ?? null,
        reportedAt: run.input.reportedAt ?? null,
        kind: run.agent === "faq" ? "RULES" : "RESULT",
        label: null,
        signals: null,
        incidentKey: run.input.incidentKey ?? null,
        groupKey: run.input.groupKey ?? null,
        userReply: null,
        servedTickets,
      };
    }
    const fb = await view(t);
    return {
      source: t.source === "RAFFLE" ? "feedback" : t.source === "SIM" ? "sim" : "console",
      createdAt: t.createdAt,
      userId: t.userId,
      activityId: t.activityId,
      content: t.content,
      drawAt: t.drawAt,
      drawAwardId: t.drawAwardId,
      reportedAt: t.reportedAt,
      kind: fb.kind,
      label: t.label,
      signals: t.signals,
      incidentKey: run.input.incidentKey ?? t.incidentKey,
      groupKey: run.input.groupKey ?? null,
      userReply: { state: fb.state, reply: fb.reply, ...(fb.citations ? { citations: fb.citations } : {}) },
      servedTickets,
    };
  });
}
