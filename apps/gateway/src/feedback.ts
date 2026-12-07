import { createHash } from "node:crypto";
import { FaqReport, type OpinionTextIn, type RcaReport } from "@marketpilot/contracts";
import {
  injectTraceparent,
  type ModelLedger,
  type RunQueue,
  type RunRepo,
  type RunRow,
} from "@marketpilot/worker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";

// 底座抽奖页的用户反馈（普通用户权限就能用）：
//   用户觉得抽奖结果不对 → 填反馈 → 生成一张工单交给 RCA Agent 排查
//   用户这边只看得到处理状态和「给用户的答复」；排查过程、证据、处置建议只在员工的排查台里看
// 答复全部由代码按结论生成（预期结果的解释来自本体），不让模型直接对用户说话

const SOURCE_PREFIX = "raffle:";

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
  // 反馈类型：用户在页面上选；不选（AUTO）时由代码按内容分（plan-phase2.md M14）
  category: z.enum(["AUTO", "RESULT", "RULES"]).default("AUTO"),
});

const FeedbackQuery = z.object({
  userId: z.string().regex(/^[A-Za-z0-9_]{3,32}$/),
});

export type FeedbackState = "PROCESSING" | "ANSWERED";

export interface FeedbackView {
  feedbackId: string;
  createdAt: string;
  content: string;
  // RESULT：抽奖结果不对，交给 RCA 排查；RULES：规则看不懂，按活动规则条款答疑
  kind: "RESULT" | "RULES";
  state: FeedbackState;
  reply: string;
  // 规则答疑引用的条款（第几条、标题），页面上跟在答复后面
  citations?: { title: string }[];
}

// 反馈分类（plan-phase2.md M14 "反馈被分成规则看不懂时走知识检索"）：由代码按关键词分，不调模型
//   从某一次抽奖记录点进来的，一律当"结果不对"（针对的是那一次的结果）
//   说到没到账、少了、扣了这类结果问题的，当"结果不对"；问规则、概率、解锁、门槛的，当"规则看不懂"
const RESULT_HINT = /没到账|没收到|没发|没给|少了|少发|不对|错了|扣了|多扣|丢了|异常|bug|故障|投诉/i;
const RULES_HINT = /规则|看不懂|什么意思|怎么算|怎么抽|怎么玩|概率|几率|解锁|保底|兜底|门槛|几次|多少次|怎么参加|兑换|活动时间|什么时候|截止|奖品有哪些|有什么奖/;

export function classifyFeedback(content: string, hasDraw: boolean): "RESULT" | "RULES" {
  if (hasDraw) return "RESULT";
  if (RESULT_HINT.test(content)) return "RESULT";
  return RULES_HINT.test(content) ? "RULES" : "RESULT";
}

// 条款标题"活动 100301 规则 第3条 奖品与概率" → "第3条 奖品与概率"
function clauseTitle(t: string): string {
  return t.replace(/^活动 \S+ 规则 /, "");
}

// 规则答疑的答复：模型答复过了引用校验才用，否则是条款原文；都没有就转人工
export function faqReply(run: Pick<RunRow, "status" | "report">): { state: FeedbackState; reply: string; citations?: { title: string }[] } {
  if (!["DONE", "FAILED", "CANCELLED"].includes(run.status))
    return { state: "PROCESSING", reply: "已收到你的问题，正在查这场活动的规则，一般几秒内给你答复。" };
  const parsed = FaqReport.safeParse(run.report);
  if (run.status !== "DONE" || !parsed.success || parsed.data.mode === "NO_MATCH")
    return { state: "ANSWERED", reply: "这个问题在活动规则里没有找到明确的说明，已经转给人工客服，核实后会尽快回复你。" };
  const r = parsed.data;
  return { state: "ANSWERED", reply: r.answer, citations: r.citations.map((c) => ({ title: clauseTitle(c.title) })) };
}

// 给用户的答复模板（预期结果码 → 答复）。报告里的 explanation 是给客服 / 运营的内部口径，不能原样发给用户：
//   售罄、黑名单、风险名单这类原因告诉用户只会让体验变差，风险名单还会提醒作弊的人"被发现了"，
//   所以和正常抽奖用同一句答复；只有用户自己能做点什么的（次数锁：继续抽就能解锁）才多说一句。
// 本体里新加了预期结果、这里没配模板的，一律用通用答复：默认不泄露
const NORMAL_REPLY =
  "已核对你这次抽奖的全过程，抽奖和发奖都正常完成，奖品已发到你的账户。抽奖结果由系统按活动概率随机产生，请放心。";
const EXPECTED_REPLIES: Record<string, string> = {
  QUOTA_LOCK_FALLBACK:
    "已核对你这次抽奖的全过程，没有异常。部分奖品需要累计抽奖达到一定次数后才会解锁，你这次抽奖时还没解锁，所以发放的是保底奖励，已经到账。继续抽奖就有机会解锁。",
  AWARD_ON_HOLD: "你抽中的奖品正在发放中，核对完成后会自动到账，请稍后留意账户。",
};

// 给用户的答复：只说结论和接下来会怎样，不暴露内部的阶段、故障码、证据、预期结果的真实原因
export function userReply(
  run: Pick<RunRow, "status" | "report">,
  reissued: string | null,
): { state: FeedbackState; reply: string } {
  if (!["DONE", "FAILED", "CANCELLED"].includes(run.status))
    return {
      state: "PROCESSING",
      reply: "已收到你的反馈，正在核对这次抽奖的全过程，一般一分钟内给你答复。",
    };
  const r: RcaReport | null = run.report;
  if (run.status !== "DONE" || !r || r.verdict === "INCONCLUSIVE") {
    return {
      state: "ANSWERED",
      reply:
        "这次没能自动核实清楚，已经转给人工客服继续跟进，核实后会尽快联系你。",
    };
  }
  if (r.verdict === "NO_ISSUE") {
    return {
      state: "ANSWERED",
      reply: (r.expectedCode && EXPECTED_REPLIES[r.expectedCode]) || NORMAL_REPLY,
    };
  }
  // ROOT_CAUSE_FOUND：确认是平台问题；补发由员工审批后执行，执行成功了就告诉用户
  if (reissued)
    return {
      state: "ANSWERED",
      reply: `核实是平台的问题，给你带来不便很抱歉。已为你补发，请到账户里查收：${reissued}`,
    };
  return {
    state: "ANSWERED",
    reply:
      "核实是平台这边的问题，不是你操作的原因。已经转给技术同学处理，处理完成后会为你补发或补偿，请留意账户变化。",
  };
}

export function registerFeedback(
  app: FastifyInstance,
  d: {
    pool: pg.Pool;
    runs: RunRepo;
    queue: RunQueue;
    ledger: ModelLedger;
    fail: (
      reply: FastifyReply,
      status: number,
      message: string,
      extra?: Record<string, unknown>,
    ) => FastifyReply;
    rateLimited: (
      req: FastifyRequest,
      reply: FastifyReply,
      bucket: string,
    ) => Promise<boolean>;
    // 舆情文本流（plan-phase2.md M15：抽奖页的真实反馈也进这条流）；没配时不进
    textStream?: ((t: OpinionTextIn) => Promise<void>) | null;
  },
): void {
  // 员工批准的补发是否已经执行成功（命令网关回读到账）
  async function reissued(runId: string): Promise<string | null> {
    const r = await d.pool.query<{ result_message: string | null }>(
      "SELECT result_message FROM action_approval WHERE run_id = $1 AND action_type = 'REISSUE_AWARD' AND result_status = 'DONE' ORDER BY at DESC LIMIT 1",
      [runId],
    );
    return r.rows[0] ? (r.rows[0].result_message ?? "补发完成") : null;
  }

  function view(run: RunRow, reissuedMsg: string | null): FeedbackView {
    const text = run.input.ticketText;
    const faq = run.agent === "faq";
    return {
      feedbackId: run.runId,
      createdAt: run.createdAt,
      // 工单原文是"用户 X 在活动 Y 反馈：<内容>"，给用户看时只回显他自己写的内容
      content: text.slice(text.indexOf("反馈：") + 3),
      kind: faq ? "RULES" : "RESULT",
      ...(faq ? faqReply(run) : userReply(run, reissuedMsg)),
    };
  }

  app.post("/raffle/feedback", async (req, reply) => {
    const body = FeedbackBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, "反馈内容 2～300 个字");
    if (await d.ledger.exhausted())
      return d.fail(reply, 429, "今天的反馈处理额度用完了，请明天再试");
    if (await d.rateLimited(req, reply, "feedback")) return reply;
    const { userId, activityId, content, drawAgoSec, drawAwardId, category } = body.data;
    const kind = category === "AUTO" ? classifyFeedback(content, drawAgoSec !== undefined) : category;
    // 同一个用户一分钟内重复提交同样的内容只算一张工单
    const key = `${kind === "RULES" ? "faq" : "feedback"}-${createHash("sha256")
      .update(`${userId}|${content}|${Math.floor(Date.now() / 60_000)}`)
      .digest("hex")
      .slice(0, 32)}`;
    const traceparent = injectTraceparent();
    const { run, deduplicated } = await d.runs.create(
      {
        // 规则看不懂 → 按条款答疑；其余 → RCA 排查
        agent: kind === "RULES" ? "faq" : "rca",
        idempotencyKey: key,
        input: {
          ticketText: `用户 ${userId} 在活动 ${activityId} 反馈：${content}`,
          userId,
          activityId,
          reportedAt: new Date().toISOString(),
          ...(drawAgoSec !== undefined
            ? {
                drawAt: new Date(Date.now() - drawAgoSec * 1000).toISOString(),
                ...(drawAwardId ? { drawAwardId } : {}),
              }
            : {}),
        },
      },
      {
        createdBy: SOURCE_PREFIX + userId,
        ...(traceparent ? { traceparent } : {}),
      },
    );
    if (!deduplicated) {
      await d.queue.enqueue(run.runId, traceparent);
      await d.runs.markEnqueued(run.runId);
      // 进舆情文本流：只计数和检测突发，不影响这张工单的处理；进不去只记日志
      d.textStream?.({ textId: run.runId, source: "FEEDBACK", activityId, userId, text: content, at: new Date().toISOString(), hasDraw: drawAgoSec !== undefined }).catch((err: unknown) =>
        req.log.warn({ err: String(err) }, "反馈进舆情文本流失败"),
      );
    }
    return reply.code(202).send(view(run, null));
  });

  // 只能查自己提交的反馈：反馈编号不可猜，同时核对提交人
  app.get<{ Params: { id: string } }>(
    "/raffle/feedback/:id",
    async (req, reply) => {
      const q = FeedbackQuery.safeParse(req.query);
      if (!q.success) return d.fail(reply, 400, "缺少用户 ID");
      const run = await d.runs.get(req.params.id);
      if (!run || run.createdBy !== SOURCE_PREFIX + q.data.userId)
        return d.fail(reply, 404, "没有这条反馈");
      return view(
        run,
        run.report?.verdict === "ROOT_CAUSE_FOUND"
          ? await reissued(run.runId)
          : null,
      );
    },
  );

  // 员工看的工单原文（排查台用）：用户的原话、针对的是哪一次抽奖、回给用户的答复
  // 不在 /raffle 下，普通用户权限会被 onRequest 挡成 403
  app.get<{ Params: { id: string } }>("/runs/:id/ticket", async (req, reply) => {
    const run = await d.runs.get(req.params.id);
    if (!run) return d.fail(reply, 404, "run 不存在");
    const fromRaffle = run.createdBy?.startsWith(SOURCE_PREFIX) ?? false;
    const fb = fromRaffle
      ? view(run, run.report?.verdict === "ROOT_CAUSE_FOUND" ? await reissued(run.runId) : null)
      : null;
    return {
      source: fromRaffle ? "feedback" : "console",
      createdAt: run.createdAt,
      userId: run.input.userId ?? null,
      activityId: run.input.activityId ?? null,
      // 用户反馈只回显用户自己写的内容；排查台的工单回显全文
      content: fb ? fb.content : run.input.ticketText,
      drawAt: run.input.drawAt ?? null,
      drawAwardId: run.input.drawAwardId ?? null,
      reportedAt: run.input.reportedAt ?? null,
      kind: fb?.kind ?? (run.agent === "faq" ? "RULES" : "RESULT"),
      userReply: fb ? { state: fb.state, reply: fb.reply, ...(fb.citations ? { citations: fb.citations } : {}) } : null,
    };
  });
}
