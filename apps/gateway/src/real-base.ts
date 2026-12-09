import { randomUUID } from "node:crypto";
import { type AgentAdapterClient, BigMarketCommandPort, BigMarketOps, issueTicket } from "@marketpilot/adapter-big-market";
import { PortError, RcaReport } from "@marketpilot/contracts";
import type { RunRepo } from "@marketpilot/worker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";

// 接真实底座（大营销 + Java agent-adapter）的接口：
//   /base/*                 真实底座的状态与故障注入（只在测试环境的 agent-adapter 打开注入器时可用）
//   /raffle/welcome-credit  抽奖页新用户的体验积分（同样只在测试环境可用）
//   /ops/*                  运营侧 ES 明细查询与低频统计，不经过 Agent；一键降级（底座 DCC 降级开关，5 分钟自动恢复）
//   /runs/:id/actions/:i/*  报告里高风险动作的审批：试执行 → 人工批准（gateway 签发票据）→ 命令网关执行 → 回读
// 票据密钥只在 gateway：worker 和模型拿不到，伪造不了（design.md §命令信封、决策表 #6）

export interface RealBaseDeps {
  client: AgentAdapterClient;
  ticketSecret: string;
}

const InjectBody = z.object({
  scenario: z.enum(["F1", "F2", "F3", "F4", "F5", "F6", "F7"]),
  seed: z.number().int().min(1).max(1_000_000).optional(),
});

const ApproveBody = z.object({
  approver: z.string().trim().min(1).max(32).default("演示审批人"),
  reason: z.string().max(200).optional(),
});

const SCENARIO_TITLES: Record<string, string> = {
  F1: "发奖消息丢失（MQ 拒收，任务表却标记已发送）",
  F2: "Redis 库存被手工改成 0（数据库还有货）",
  F3: "次数锁未解锁走兜底（预期结果，不是故障）",
  F4: "规则树接错（扣了库存却发兜底奖品）",
  F5: "活动未装配就开放（Redis 里没有奖品库存）",
  F6: "黑名单接管（预期结果，不是故障）",
  F7: "风控中台封号（模拟外部系统，预期结果）",
};

// 注入手段（演示页展示）：除 F7 外都是在大营销上真实制造的；风控中台是外部系统，底座没有对接，F7 由适配层模拟
const SCENARIO_HOW: Record<string, string> = {
  F1: "给发奖队列临时下发拒收策略，底座不开发布确认，消息丢了任务表却记成已发送。",
  F2: "把随机积分的 Redis 库存直接 SET 成 0，再让用户抽奖：抽中它时库存扣减失败、走兜底。下一次注入前自动恢复原值。",
  F3: "一批新用户各抽一次，挑一个抽中「抽满 N 次才解锁」的奖品、被次数锁拦下走兜底的用户。底座什么都不改。",
  F4: "给主规则树加一条「库存扣减成功 → 兜底」的连线并清掉底座的规则树缓存。下一次注入前自动删掉这条连线。",
  F5: "删掉策略下所有奖品的 Redis 库存 key（模拟 Redis 迁移后没重新装配），再开放抽奖：库存扣减全部失败、走兜底。下一次注入前自动恢复。",
  F6: "把目标用户加进策略的黑名单规则，再让他抽奖。",
  F7: "风控中台是外部系统，这里用一张名单表模拟：随机把一个账号列入高风险名单，再让他抽奖。",
};

export function registerRealBase(
  app: FastifyInstance,
  d: {
    pool: pg.Pool;
    runs: RunRepo;
    base: RealBaseDeps | null;
    fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => FastifyReply;
    rateLimited: (req: FastifyRequest, reply: FastifyReply, bucket: string) => Promise<boolean>;
  },
): void {
  const ops = d.base ? new BigMarketOps(d.base.client) : null;
  const commands = d.base ? new BigMarketCommandPort(d.base.client) : null;

  // 把端口错误转成 HTTP 状态
  const portFail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof PortError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "INVALID_ARGS" ? 400 : err.code === "PERMISSION_DENIED" ? 403 : 503;
      return d.fail(reply, status, err.message, { code: err.code });
    }
    return d.fail(reply, 502, `调用真实底座失败：${err instanceof Error ? err.message : String(err)}`);
  };

  app.get("/base/status", async () => {
    if (!ops) return { configured: false };
    try {
      return {
        configured: true,
        scenarios: Object.entries(SCENARIO_TITLES).map(([id, title]) => ({ id, title, how: SCENARIO_HOW[id] })),
        health: await ops.health(),
      };
    } catch (err) {
      return { configured: true, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // 真实底座故障注入：在大营销上真的抽奖、真的制造故障，返回工单
  app.post("/base/inject", async (req, reply) => {
    if (!ops) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    if (await d.rateLimited(req, reply, "inject")) return reply;
    const body = InjectBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const seed = body.data.seed ?? 1 + Math.floor(Math.random() * 999_999);
    try {
      const r = await ops.inject(body.data.scenario, seed);
      return { ...r, seed, title: SCENARIO_TITLES[r.scenario] ?? r.scenario, base: "big-market" };
    } catch (err) {
      return portFail(reply, err);
    }
  });

  // 恢复注入改过的底座状态
  app.post("/base/reset", async (req, reply) => {
    if (!ops) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    if (await d.rateLimited(req, reply, "inject")) return reply;
    try {
      return await ops.reset();
    } catch (err) {
      return portFail(reply, err);
    }
  });

  // 抽奖页（raffle 子站点，Caddy 转发到这里）新用户的体验积分
  const WelcomeBody = z.object({ userId: z.string().regex(/^[A-Za-z0-9_]{3,32}$/) });
  app.post("/raffle/welcome-credit", async (req, reply) => {
    if (!ops) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    if (await d.rateLimited(req, reply, "welcome")) return reply;
    const body = WelcomeBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, "用户 ID 只能是 3-32 位字母、数字、下划线");
    try {
      return await ops.welcomeCredit(body.data.userId);
    } catch (err) {
      return portFail(reply, err);
    }
  });

  // ---------- 运营侧 ES 查询 ----------
  const OrdersQuery = z.object({
    userId: z.string().max(64).optional(),
    activityId: z.string().regex(/^\d{1,19}$/).optional(),
    state: z.enum(["create", "used", "cancel"]).optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    size: z.coerce.number().int().min(1).max(200).optional(),
  });
  app.get("/ops/raffle-orders", async (req, reply) => {
    if (!ops) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    const q = OrdersQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    try {
      return await ops.raffleOrders(stripUndefined(q.data));
    } catch (err) {
      return portFail(reply, err);
    }
  });

  const StatsQuery = z.object({
    activityId: z.string().regex(/^\d{1,19}$/),
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    interval: z.string().regex(/^\d+[smhd]$/).optional(),
  });
  app.get("/ops/raffle-stats", async (req, reply) => {
    if (!ops) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    const q = StatsQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    try {
      return await ops.raffleStats(stripUndefined(q.data));
    } catch (err) {
      return portFail(reply, err);
    }
  });

  // ---------- 一键降级 ----------
  // 底座自带的全站降级开关（抽奖入口第一步检查，开着就返回「活动已降级」），这里只补入口：
  // 运营点一下就是审批（演示环境没有第二个审批人），gateway 签发绑定参数的票据，命令网关验票、落幂等行、写开关、探测抽奖回读；
  // 每次最长 5 分钟，到点由 agent-adapter 自动恢复（design.md §补偿动作「活动降级 ↔ 恢复」）
  app.get("/ops/degrade", async (_req, reply) => {
    if (!ops) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    try {
      return await ops.degradeStatus();
    } catch (err) {
      return portFail(reply, err);
    }
  });

  const DegradeBody = z.object({
    reason: z.string().trim().min(1, "降级要写原因").max(100),
    operator: z.string().trim().min(1).max(32).default("演示运营"),
  });
  app.post("/ops/degrade", async (req, reply) => {
    if (!ops || !commands || !d.base) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    if (await d.rateLimited(req, reply, "degrade")) return reply;
    const body = DegradeBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    // 每次点击一个新幂等键：同一次点击的重试按重放处理，不会开两个窗口；"已经在降级中"由命令网关拒绝
    const action = { type: "DEGRADE_ON", idempotencyKey: `degrade:on:${randomUUID()}`, payload: { reason: body.data.reason } };
    try {
      const ticket = issueTicket({ ...action, approver: body.data.operator }, d.base.ticketSecret);
      const r = await commands.execute({ ...action, approvalTicket: ticket.ticket, dryRun: false, actor: { userId: body.data.operator, runId: "ops", stepId: "degrade-on" } });
      return { ...r, state: await ops.degradeStatus() };
    } catch (err) {
      return portFail(reply, err);
    }
  });

  const RestoreBody = z.object({
    windowId: z.number().int().positive(),
    operator: z.string().trim().min(1).max(32).default("演示运营"),
  });
  app.post("/ops/degrade/restore", async (req, reply) => {
    if (!ops || !commands || !d.base) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    if (await d.rateLimited(req, reply, "degrade")) return reply;
    const body = RestoreBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    // 恢复失败（底座暂时不通）时要能再点一次，所以每次点击也是新键；窗口编号对不上由命令网关拒绝
    const action = {
      type: "DEGRADE_OFF",
      idempotencyKey: `degrade:off:${body.data.windowId}:${randomUUID()}`,
      payload: { windowId: String(body.data.windowId) },
    };
    try {
      const ticket = issueTicket({ ...action, approver: body.data.operator }, d.base.ticketSecret);
      const r = await commands.execute({ ...action, approvalTicket: ticket.ticket, dryRun: false, actor: { userId: body.data.operator, runId: "ops", stepId: "degrade-off" } });
      return { ...r, state: await ops.degradeStatus() };
    } catch (err) {
      return portFail(reply, err);
    }
  });

  // ---------- 动作审批 ----------
  // 取出报告里第 i 个可执行动作（必须由代码绑定了参数和幂等键）
  async function actionOf(runId: string, index: number) {
    const run = await d.runs.get(runId);
    if (!run) return { error: [404, "run 不存在"] as const };
    if (run.datasetId) return { error: [409, "这是仿真底座上的 run，没有真实动作可执行"] as const };
    const report = RcaReport.safeParse(run.report);
    if (!report.success) return { error: [409, "run 还没有报告"] as const };
    const action = report.data.actions[index];
    if (!action) return { error: [404, "没有这个动作"] as const };
    if (!action.needsApproval || !action.payload || !action.idempotencyKey) return { error: [409, "这个动作不需要审批或没有可执行参数"] as const };
    return { run, action: { ...action, payload: action.payload, idempotencyKey: action.idempotencyKey } };
  }

  async function record(
    runId: string,
    index: number,
    a: { type: string; idempotencyKey: string; payload: Record<string, string> },
    decision: string,
    approver: string,
    ticketId: string | null,
    result: { status?: string; message?: string; detail?: unknown } | null,
  ) {
    await d.pool.query(
      `INSERT INTO action_approval (run_id, action_index, action_type, idempotency_key, payload, decision, approver, ticket_id, result_status, result_message, result_detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [runId, index, a.type, a.idempotencyKey, JSON.stringify(a.payload), decision, approver, ticketId, result?.status ?? null, result?.message ?? null, result?.detail ? JSON.stringify(result.detail) : null],
    );
  }

  type Params = { Params: { id: string; index: string } };
  const indexOf = (s: string) => (/^\d{1,2}$/.test(s) ? Number(s) : -1);

  app.get<{ Params: { id: string } }>("/runs/:id/approvals", async (req) => {
    const r = await d.pool.query(
      `SELECT action_index AS "actionIndex", action_type AS "actionType", idempotency_key AS "idempotencyKey", decision, approver, ticket_id AS "ticketId",
              result_status AS "status", result_message AS "message", result_detail AS "detail", at
         FROM action_approval WHERE run_id = $1 ORDER BY at`,
      [req.params.id],
    );
    return r.rows;
  });

  // 试执行：审批卡打开时调一次，Java 侧做全部前置检查（中奖记录、待发放表、健康门禁），不落库
  app.post<Params>("/runs/:id/actions/:index/preview", async (req, reply) => {
    if (!commands) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    const index = indexOf(req.params.index);
    const found = await actionOf(req.params.id, index);
    if ("error" in found) return d.fail(reply, found.error![0], found.error![1]);
    const { action } = found;
    try {
      const r = await commands.execute({
        type: action.type,
        payload: action.payload,
        idempotencyKey: action.idempotencyKey,
        dryRun: true,
        actor: { userId: "preview", runId: req.params.id, stepId: `action-${index}` },
      });
      await record(req.params.id, index, action, "DRY_RUN", "-", null, r);
      return r;
    } catch (err) {
      return portFail(reply, err);
    }
  });

  // 批准并执行：gateway 签发绑定 payload 哈希的一次性票据，命令网关验票、过健康门禁、按幂等键执行并回读
  app.post<Params>("/runs/:id/actions/:index/approve", async (req, reply) => {
    if (!commands || !d.base) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    if (await d.rateLimited(req, reply, "approve")) return reply;
    const body = ApproveBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const index = indexOf(req.params.index);
    const found = await actionOf(req.params.id, index);
    if ("error" in found) return d.fail(reply, found.error![0], found.error![1]);
    const { action } = found;
    let ticket: ReturnType<typeof issueTicket>;
    try {
      ticket = issueTicket({ type: action.type, idempotencyKey: action.idempotencyKey, payload: action.payload, approver: body.data.approver }, d.base.ticketSecret);
    } catch (err) {
      return d.fail(reply, 503, err instanceof Error ? err.message : String(err));
    }
    try {
      const r = await commands.execute({
        type: action.type,
        payload: action.payload,
        idempotencyKey: action.idempotencyKey,
        approvalTicket: ticket.ticket,
        dryRun: false,
        actor: { userId: body.data.approver, runId: req.params.id, stepId: `action-${index}` },
      });
      await record(req.params.id, index, action, "APPROVED", body.data.approver, ticket.claims.ticketId, r);
      return { ...r, ticketId: ticket.claims.ticketId };
    } catch (err) {
      await record(req.params.id, index, action, "APPROVED", body.data.approver, ticket.claims.ticketId, { status: "FAILED", message: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
      return portFail(reply, err);
    }
  });

  app.post<Params>("/runs/:id/actions/:index/reject", async (req, reply) => {
    const body = ApproveBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const index = indexOf(req.params.index);
    const found = await actionOf(req.params.id, index);
    if ("error" in found) return d.fail(reply, found.error![0], found.error![1]);
    await record(req.params.id, index, found.action, "REJECTED", body.data.approver, null, { status: "REJECTED", message: body.data.reason ?? "审批人驳回" });
    return { status: "REJECTED", message: body.data.reason ?? "审批人驳回" };
  });

  // 查命令执行状态（ACCEPTED 的会在 Java 侧再回读一次）
  app.get<Params>("/runs/:id/actions/:index/status", async (req, reply) => {
    if (!commands) return d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");
    const found = await actionOf(req.params.id, indexOf(req.params.index));
    if ("error" in found) return d.fail(reply, found.error![0], found.error![1]);
    try {
      return await commands.status(found.action.idempotencyKey);
    } catch (err) {
      return portFail(reply, err);
    }
  });
}

function stripUndefined<T extends Record<string, unknown>>(o: T): { [K in keyof T]-?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]-?: Exclude<T[K], undefined> };
}
