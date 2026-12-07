import { type AgentAdapterClient, BigMarketCommandPort, issueTicket } from "@marketpilot/adapter-big-market";
import { CopilotResume, CopilotRunInput, ManagedActivity, PortError, type RollbackPayload } from "@marketpilot/contracts";
import { CopilotSessionRepo, type ModelLedger, type ResumeError, type RunQueue, type RunRepo } from "@marketpilot/worker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";

// 活动配置 Copilot 的接口（plan-phase2.md M11，员工权限）：
//   POST /copilot/runs                 一句话需求 → 新建会话（异步，进度走 /runs/:id/events）
//   GET  /copilot/runs[/:id]           会话列表 / 详情（停在哪、审批卡、结果、审批留痕）
//   POST /copilot/runs/:id/answer      回答反问
//   POST /copilot/runs/:id/approve     批准：gateway 按审批卡上的 payload 签票据，worker 带票据提交
//   POST /copilot/runs/:id/reject      驳回
//   POST /copilot/runs/:id/revise      带意见重新生成
//   GET  /copilot/activities           Copilot 建过的活动（含漂移比对结果）
//   POST /copilot/activities/:id/offline/preview  下线：按底座当前配置哈希试执行，出审批卡（不签票据）
//   POST /copilot/activities/:id/offline          批准下线：按审批卡上的 payload 签票据，命令网关执行
// 票据只在这里签：模型和 worker 都拿不到密钥；票据绑定审批卡的类型、幂等键和 payload 哈希，改一个字都过不了验票

export interface CopilotDeps {
  pool: pg.Pool;
  runs: RunRepo;
  queue: RunQueue;
  ledger: ModelLedger;
  // 没配真实底座或没打开开关时为空，接口全部返回 404
  base: { client: AgentAdapterClient; ticketSecret: string } | null;
  fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => FastifyReply;
  rateLimited: (req: FastifyRequest, reply: FastifyReply, bucket: string) => Promise<boolean>;
}

const CreateBody = CopilotRunInput.extend({ idempotencyKey: z.string().min(8).max(128) });
const AnswerBody = z.object({ text: z.string().trim().min(1).max(500) });
const Approver = z.string().trim().min(1).max(32).default("演示审批人");
const ApproveBody = z.object({ approver: Approver });
const RejectBody = z.object({ approver: Approver, reason: z.string().trim().max(200).optional() });
const ReviseBody = z.object({ approver: Approver, feedback: z.string().trim().min(1).max(300) });
const OfflineBody = z.object({ approver: Approver, expectedConfigHash: z.string().regex(/^[0-9a-f]{64}$/) });
const ActivityId = z.string().regex(/^\d{1,12}$/);
// 底座单个活动的读视图（只取下线要用的字段）
const ActivityView = z.object({ configHash: z.string(), managed: z.boolean(), state: z.string().nullish() });

// 下线命令（design.md §运行中活动的变更分级：冻结项要改，就下线旧活动、重建新活动）。一个活动只能下线一次，幂等键按活动号
const offlineAction = (activityId: string, expectedConfigHash: string) => ({
  type: "ROLLBACK_STRATEGY_CONFIG" as const,
  idempotencyKey: `copilot-rollback-${activityId}`,
  payload: { activityId, expectedConfigHash } satisfies RollbackPayload,
});

const RESUME_ERRORS: Record<ResumeError, [number, string]> = {
  NOT_FOUND: [404, "会话不存在"],
  NOT_WAITING: [409, "这个会话现在没在等回复（可能已经处理过了）"],
  KIND_MISMATCH: [409, "会话在等的不是这种回复"],
};

type Params = { Params: { id: string } };

// 命令端口的错误映射成状态码（和真实底座审批接口一致）
function portStatus(err: unknown): [number, string] {
  if (err instanceof PortError) return [err.code === "NOT_FOUND" ? 404 : err.code === "INVALID_ARGS" ? 400 : err.code === "PERMISSION_DENIED" ? 403 : 503, err.message];
  return [502, `调用真实底座失败：${err instanceof Error ? err.message : String(err)}`];
}

export function registerCopilot(app: FastifyInstance, d: CopilotDeps): void {
  const sessions = new CopilotSessionRepo(d.pool);
  const off = (reply: FastifyReply) => d.fail(reply, 404, "Copilot 没有启用（需要真实底座和 COPILOT_ENABLED=true）");

  app.get("/copilot/status", async () => ({ enabled: d.base !== null }));

  app.post("/copilot/runs", async (req, reply) => {
    if (!d.base) return off(reply);
    const body = CreateBody.safeParse(req.body);
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    if (await d.ledger.exhausted()) return d.fail(reply, 429, d.ledger.guard() ?? "今日演示额度已用完");
    if (await d.rateLimited(req, reply, "copilot")) return reply;
    const { idempotencyKey, ...input } = body.data;
    const r = await sessions.create(input, `copilot:${idempotencyKey}`, { createdBy: req.ip });
    if (!r.deduplicated) await enqueue(r.runId);
    return reply.code(202).send(r);
  });

  app.get("/copilot/runs", async (_req, reply) => {
    if (!d.base) return off(reply);
    return (await sessions.listRecent(20)).map((s) => ({
      runId: s.runId,
      request: s.request.slice(0, 80),
      status: s.status,
      waiting: s.pending?.kind ?? null,
      outcome: s.result?.outcome ?? null,
      createdAt: s.createdAt,
    }));
  });

  app.get<Params>("/copilot/runs/:id", async (req, reply) => {
    if (!d.base) return off(reply);
    const [run, s] = await Promise.all([d.runs.get(req.params.id), sessions.get(req.params.id)]);
    if (!run || !s) return d.fail(reply, 404, "会话不存在");
    const decisions = await d.pool.query(
      "SELECT kind, decision, approver, idempotency_key, ticket_id, detail, at FROM copilot_decision WHERE run_id = $1 ORDER BY at",
      [req.params.id],
    );
    return {
      runId: run.runId,
      status: run.status,
      error: run.error,
      request: s.request,
      pending: s.pending,
      result: s.result,
      decisions: decisions.rows.map((x) => ({ ...x, at: (x.at as Date).toISOString() })),
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
    };
  });

  const enqueue = async (runId: string) => {
    await d.queue.enqueue(runId);
    await d.runs.markEnqueued(runId);
  };

  // 写回复 → 入队；失败时按原因给状态码
  const resume = async (reply: FastifyReply, runId: string, r: CopilotResume, audit?: { ticketId?: string; detail?: unknown }) => {
    const res = await sessions.submitResume(runId, CopilotResume.parse(r), audit);
    if (!res.ok) {
      const [status, message] = RESUME_ERRORS[res.error];
      return d.fail(reply, status, message, { code: res.error });
    }
    await enqueue(runId);
    return reply.code(202).send({ runId, status: "QUEUED" });
  };

  app.post<Params>("/copilot/runs/:id/answer", async (req, reply) => {
    if (!d.base) return off(reply);
    const body = AnswerBody.safeParse(req.body);
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    return resume(reply, req.params.id, { kind: "ANSWER", text: body.data.text });
  });

  app.post<Params>("/copilot/runs/:id/approve", async (req, reply) => {
    if (!d.base) return off(reply);
    if (await d.rateLimited(req, reply, "approve")) return reply;
    const body = ApproveBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const s = await sessions.get(req.params.id);
    if (!s) return d.fail(reply, 404, "会话不存在");
    if (s.pending?.kind !== "APPROVAL") return d.fail(reply, 409, "这个会话现在没在等审批", { code: "NOT_WAITING" });
    const card = s.pending.card;
    // 票据签的是审批卡上展示给人看的那份 payload；worker 提交时用的是同一份（图里 prepared.payload）
    let ticket: ReturnType<typeof issueTicket>;
    try {
      ticket = issueTicket({ type: card.commandType, idempotencyKey: card.idempotencyKey, payload: card.payload, approver: body.data.approver, ttlSec: 600 }, d.base.ticketSecret);
    } catch (err) {
      return d.fail(reply, 503, err instanceof Error ? err.message : String(err));
    }
    return resume(
      reply,
      req.params.id,
      { kind: "DECISION", decision: "APPROVE", approver: body.data.approver, ticket: ticket.ticket },
      { ticketId: ticket.claims.ticketId, detail: { commandType: card.commandType, summary: card.summary } },
    );
  });

  app.post<Params>("/copilot/runs/:id/reject", async (req, reply) => {
    if (!d.base) return off(reply);
    const body = RejectBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    return resume(reply, req.params.id, { kind: "DECISION", decision: "REJECT", approver: body.data.approver, ...(body.data.reason ? { feedback: body.data.reason } : {}) });
  });

  app.post<Params>("/copilot/runs/:id/revise", async (req, reply) => {
    if (!d.base) return off(reply);
    const body = ReviseBody.safeParse(req.body);
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    return resume(reply, req.params.id, { kind: "DECISION", decision: "REVISE", approver: body.data.approver, feedback: body.data.feedback });
  });

  app.get("/copilot/activities", async (_req, reply) => {
    if (!d.base) return off(reply);
    try {
      return z.array(ManagedActivity).parse(await d.base.client.request("GET", "/agent/v1/copilot/activities"));
    } catch (err) {
      return d.fail(reply, 502, `读取底座失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // 下线第一步：读底座当前配置哈希 → 试执行（命令网关检查是 Copilot 建的、还在运行、版本一致，不落库）→ 审批卡
  app.post<Params>("/copilot/activities/:id/offline/preview", async (req, reply) => {
    if (!d.base) return off(reply);
    const id = ActivityId.safeParse(req.params.id);
    if (!id.success) return d.fail(reply, 400, "活动号不合法");
    try {
      const a = ActivityView.parse(await d.base.client.request("GET", `/agent/v1/copilot/activities/${id.data}`));
      if (!a.managed) return d.fail(reply, 409, `活动 ${id.data} 不是 Copilot 建的，不能在这里下线`);
      if (a.state !== "ACTIVE") return d.fail(reply, 409, `活动 ${id.data} 已经下线`);
      const action = offlineAction(id.data, a.configHash);
      const r = await new BigMarketCommandPort(d.base.client).execute({ ...action, dryRun: true, actor: { userId: "preview", runId: `offline-${id.data}`, stepId: "preview" } });
      if (r.status !== "ACCEPTED") return d.fail(reply, 409, r.message ?? `试执行没通过：${r.status}`, { code: r.status });
      return { card: { commandType: action.type, idempotencyKey: action.idempotencyKey, payload: action.payload, summary: r.message ?? "" }, dryRun: { status: r.status, message: r.message ?? "" } };
    } catch (err) {
      const [status, message] = portStatus(err);
      return d.fail(reply, status, message);
    }
  });

  // 下线第二步：人批准 → 按审批卡上的 payload 签票据 → 命令网关验票、按幂等键执行。审批期间配置被改过，网关按版本拒绝
  app.post<Params>("/copilot/activities/:id/offline", async (req, reply) => {
    if (!d.base) return off(reply);
    const id = ActivityId.safeParse(req.params.id);
    const body = OfflineBody.safeParse(req.body ?? {});
    if (!id.success) return d.fail(reply, 400, "活动号不合法");
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    if (await d.rateLimited(req, reply, "approve")) return reply;
    const action = offlineAction(id.data, body.data.expectedConfigHash);
    try {
      // 审批记到建这个活动的 Copilot 会话上（copilot_decision 按会话存）
      const managed = z.array(ManagedActivity).parse(await d.base.client.request("GET", "/agent/v1/copilot/activities")).find((m) => String(m.activityId) === id.data);
      if (!managed) return d.fail(reply, 409, `活动 ${id.data} 不是 Copilot 建的，不能在这里下线`);
      let ticket: ReturnType<typeof issueTicket>;
      try {
        ticket = issueTicket({ ...action, approver: body.data.approver, ttlSec: 120 }, d.base.ticketSecret);
      } catch (err) {
        return d.fail(reply, 503, err instanceof Error ? err.message : String(err));
      }
      const r = await new BigMarketCommandPort(d.base.client).execute({
        ...action,
        approvalTicket: ticket.ticket,
        dryRun: false,
        actor: { userId: body.data.approver, runId: managed.runId, stepId: `offline-${id.data}` },
      });
      await d.pool
        .query("INSERT INTO copilot_decision (run_id, kind, decision, approver, idempotency_key, ticket_id, detail) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
          managed.runId,
          "OFFLINE",
          "APPROVE",
          body.data.approver,
          action.idempotencyKey,
          ticket.claims.ticketId,
          JSON.stringify({ commandType: action.type, activityId: id.data, status: r.status, message: r.message ?? null }),
        ])
        .catch(() => undefined);
      const ok = r.status === "DONE" || r.status === "ALREADY_DONE";
      if (!ok) return d.fail(reply, 409, r.message ?? `下线没有执行：${r.status}`, { code: r.status });
      return { ...r, ticketId: ticket.claims.ticketId };
    } catch (err) {
      const [status, message] = portStatus(err);
      return d.fail(reply, status, message);
    }
  });
}
