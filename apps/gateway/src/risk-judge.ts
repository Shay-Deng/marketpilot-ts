import { createHash, randomUUID } from "node:crypto";
import { type AgentAdapterClient, BigMarketCommandPort, BigMarketRiskBatchPort, issueTicket } from "@marketpilot/adapter-big-market";
import {
  ADD_TO_RISK_LIST,
  PortError,
  REMOVE_FROM_RISK_LIST,
  type RiskAction,
  RiskBrief,
  type RiskListPayload,
} from "@marketpilot/contracts";
import { ALERTS_KEY, alertText, type ModelLedger, type RunQueue, type RunRepo, type StreamAlert } from "@marketpilot/worker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { z } from "zod";

// 风控研判的接口（plan-phase2.md M16；design §研判与处置、§审批）：
//   GET  /risk/judge/alerts                         流水线最近的活动信号告警
//   POST /risk/judge/runs                           员工手动发起研判（带时间窗）
//   GET  /risk/judge/runs[/:id]                     研判列表 / 详情（简报 + 每个处置的审批状态）
//   POST /risk/judge/runs/:id/actions/:aid/approve  批准（可勾掉部分账号；和拉新计划有交集的要两人会签）
//   POST /risk/judge/runs/:id/actions/:aid/reject   驳回
//   POST /risk/judge/runs/:id/actions/:aid/revoke   撤销已执行的名单处置
//   POST /risk/judge/revoke-all                     测试环境清理：撤销这个活动全部研判处置
//   GET  /risk/judge/actions                        活动的风险名单（中台侧的处置记录）
//   POST /risk/judge/probe-draw                     测试环境：让某个账号真实抽一次，验证名单是否生效（只拿兜底奖）
// 研判 Agent 没有写工具：名单写入只在这里发生——gateway 签票据，命令网关验票、按幂等键执行、回读

export interface RiskJudgeDeps {
  pool: pg.Pool;
  redis: Pick<Redis, "lrange">;
  runs: Pick<RunRepo, "create" | "get" | "markEnqueued" | "listRecentByAgent">;
  queue: Pick<RunQueue, "enqueue">;
  ledger: Pick<ModelLedger, "exhausted" | "guard">;
  base: { client: AgentAdapterClient; ticketSecret: string } | null;
  store?: RiskDecisionStore;
  now?: () => number;
  fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => FastifyReply;
  rateLimited: (req: FastifyRequest, reply: FastifyReply, bucket: string) => Promise<boolean>;
}

// ---------- 审批状态机（纯函数，单测覆盖） ----------

export type DecisionKind = "SIGNED" | "APPROVED" | "FAILED" | "REJECTED" | "EXPIRED" | "REVOKED";

export interface DecisionRow {
  actionId: string;
  actionType: string;
  decision: DecisionKind;
  approver: string;
  members: string[];
  excluded: string[];
  idempotencyKey: string | null;
  ticketId: string | null;
  resultStatus: string | null;
  resultMessage: string | null;
  resultDetail: unknown;
  at: string;
}
export type NewDecision = Omit<DecisionRow, "at">;

export type ActionStatus = "PENDING" | "PARTIAL" | "APPROVED" | "REJECTED" | "EXPIRED" | "REVOKED";

export interface ActionState {
  status: ActionStatus;
  // 当前这一轮已经签字的人（会签用）
  signers: string[];
  // 这一轮锁定的成员（第一个签字时定下）；没人签过时是全部成员
  members: string[];
  excluded: string[];
  // 已经执行的那一次（APPROVED 行）
  executed: DecisionRow | null;
  lastError: string | null;
  expiredRecorded: boolean;
}

export function actionState(action: RiskAction, rows: DecisionRow[], nowMs: number): ActionState {
  const mine = rows.filter((r) => r.actionId === action.actionId);
  const has = (k: DecisionKind) => mine.some((r) => r.decision === k);
  const executed = mine.find((r) => r.decision === "APPROVED") ?? null;
  const lastFailed = mine.map((r) => r.decision).lastIndexOf("FAILED");
  const round = mine.slice(lastFailed + 1).filter((r) => r.decision === "SIGNED");
  const failed = lastFailed >= 0 ? mine[lastFailed]! : null;
  const base: ActionState = {
    status: "PENDING",
    signers: round.map((r) => r.approver),
    members: round[0]?.members ?? executed?.members ?? action.members,
    excluded: round[0]?.excluded ?? executed?.excluded ?? [],
    executed,
    lastError: failed && round.length === 0 ? failed.resultMessage : null,
    expiredRecorded: has("EXPIRED"),
  };
  if (has("REVOKED")) return { ...base, status: "REVOKED" };
  if (executed) return { ...base, status: "APPROVED" };
  if (has("REJECTED")) return { ...base, status: "REJECTED" };
  // 超时一律按拒绝处理（design §审批时限）
  if (has("EXPIRED") || nowMs > Date.parse(action.expiresAt)) return { ...base, status: "EXPIRED" };
  return { ...base, status: round.length > 0 ? "PARTIAL" : "PENDING" };
}

export type ApprovalPlan =
  | { kind: "error"; status: number; code: string; message: string; recordExpired?: boolean }
  | { kind: "sign"; members: string[]; excluded: string[]; signers: string[] }
  | { kind: "execute"; members: string[]; excluded: string[]; signers: string[] };

export function planApproval(action: RiskAction, st: ActionState, input: { approver: string; exclude: string[] }, initiator: string | null): ApprovalPlan {
  const err = (status: number, code: string, message: string, recordExpired?: boolean): ApprovalPlan => ({ kind: "error", status, code, message, ...(recordExpired ? { recordExpired } : {}) });
  if (st.status === "APPROVED" || st.status === "REJECTED" || st.status === "REVOKED") return err(409, "ALREADY_DECIDED", `这个处置已经${{ APPROVED: "批准执行", REJECTED: "驳回", REVOKED: "撤销" }[st.status]}了`);
  if (st.status === "EXPIRED") return err(409, "EXPIRED", "已经超过审批时限，按驳回处理；需要的话重新发起研判", !st.expiredRecorded);
  if (initiator && input.approver === initiator) return err(403, "SELF_APPROVAL", "发起研判的人不能自己审批");
  if (st.signers.includes(input.approver)) return err(409, "DUPLICATE_SIGNER", "会签要两个不同的审批人，你已经签过了");

  let members = st.members;
  let excluded = st.excluded;
  // 第一个签字时定成员：勾掉的账号必须在名单里，剩下的至少 1 个；后面的签字沿用
  if (st.signers.length === 0 && action.type === "ADD_TO_RISK_LIST") {
    const unknown = input.exclude.filter((u) => !action.members.includes(u));
    if (unknown.length) return err(400, "UNKNOWN_MEMBER", `这些账号不在处置名单里：${unknown.slice(0, 5).join("、")}`);
    excluded = [...new Set(input.exclude)].sort();
    members = action.members.filter((m) => !excluded.includes(m));
    if (members.length === 0) return err(400, "EMPTY_MEMBERS", "账号全被勾掉了；不想执行请直接驳回");
  }
  const signers = [...st.signers, input.approver];
  if (signers.length < action.requiredApprovals) return { kind: "sign", members, excluded, signers };
  if (action.coSigner && !signers.includes(action.coSigner)) return err(403, "COSIGNER_REQUIRED", `这批账号和拉新计划有交集，需要计划负责人「${action.coSigner}」会签`);
  return { kind: "execute", members, excluded, signers };
}

// 命令 payload：值全是字符串，账号按字典序、逗号连接（和票据哈希的规范化一致）
export function addPayload(activityId: string, runId: string, action: RiskAction, members: string[], verdict: string): RiskListPayload {
  const sorted = [...members].sort();
  const reasons = Object.fromEntries(sorted.map((m) => [m, action.memberReasons[m] ?? ""]).filter(([, r]) => r));
  return {
    activityId,
    userIds: sorted.join(","),
    actionId: action.actionId,
    runId,
    reason: `研判 ${verdict}：${action.summary}`.slice(0, 200),
    memberReasons: JSON.stringify(reasons),
  };
}

// 幂等键带成员哈希：执行失败后改选成员重新审批是一条新命令；同一组成员重复提交只执行一次
export function addKey(actionId: string, members: string[]): string {
  return `risk-add-${actionId}-${createHash("sha256").update([...members].sort().join(",")).digest("hex").slice(0, 12)}`;
}

// ---------- 存储 ----------

export interface DecisionTx {
  list(): Promise<DecisionRow[]>;
  insert(r: NewDecision): Promise<void>;
}
export interface RiskDecisionStore {
  list(runIds: string[]): Promise<Map<string, DecisionRow[]>>;
  // 同一个处置串行处理：会签的两个签字同时到，也只会执行一次
  withAction<T>(runId: string, actionId: string, fn: (tx: DecisionTx) => Promise<T>): Promise<T>;
  // 撤销全部时，找出这些处置属于哪个研判
  runsOfActions(actionIds: string[]): Promise<{ runId: string; actionId: string; actionType: string; members: string[] }[]>;
  insert(runId: string, r: NewDecision): Promise<void>;
}

const COLS = `action_id, action_type, decision, approver, members, excluded, idempotency_key, ticket_id, result_status, result_message, result_detail, at`;
function toRow(r: Record<string, unknown>): DecisionRow {
  return {
    actionId: r["action_id"] as string,
    actionType: r["action_type"] as string,
    decision: r["decision"] as DecisionKind,
    approver: r["approver"] as string,
    members: (r["members"] as string[]) ?? [],
    excluded: (r["excluded"] as string[]) ?? [],
    idempotencyKey: (r["idempotency_key"] as string | null) ?? null,
    ticketId: (r["ticket_id"] as string | null) ?? null,
    resultStatus: (r["result_status"] as string | null) ?? null,
    resultMessage: (r["result_message"] as string | null) ?? null,
    resultDetail: r["result_detail"] ?? null,
    at: (r["at"] as Date).toISOString(),
  };
}
const INSERT = `INSERT INTO risk_action_decision (run_id, action_id, action_type, decision, approver, members, excluded, idempotency_key, ticket_id, result_status, result_message, result_detail)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;
const insertParams = (runId: string, r: NewDecision) => [
  runId, r.actionId, r.actionType, r.decision, r.approver, JSON.stringify(r.members), JSON.stringify(r.excluded),
  r.idempotencyKey, r.ticketId, r.resultStatus, r.resultMessage, r.resultDetail == null ? null : JSON.stringify(r.resultDetail),
];

export class PgRiskDecisionStore implements RiskDecisionStore {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async list(runIds: string[]): Promise<Map<string, DecisionRow[]>> {
    const out = new Map<string, DecisionRow[]>();
    if (runIds.length === 0) return out;
    const r = await this.pool.query(`SELECT run_id, ${COLS} FROM risk_action_decision WHERE run_id = ANY($1) ORDER BY id`, [runIds]);
    for (const x of r.rows) out.set(x.run_id as string, [...(out.get(x.run_id as string) ?? []), toRow(x)]);
    return out;
  }

  async withAction<T>(runId: string, actionId: string, fn: (tx: DecisionTx) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`risk-action:${runId}:${actionId}`]);
      const out = await fn({
        list: async () => (await c.query(`SELECT ${COLS} FROM risk_action_decision WHERE run_id = $1 ORDER BY id`, [runId])).rows.map(toRow),
        insert: async (r) => void (await c.query(INSERT, insertParams(runId, r))),
      });
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async runsOfActions(actionIds: string[]) {
    if (actionIds.length === 0) return [];
    const r = await this.pool.query(
      `SELECT DISTINCT ON (action_id) run_id, action_id, action_type, members FROM risk_action_decision
        WHERE action_id = ANY($1) AND decision = 'APPROVED' ORDER BY action_id, id DESC`,
      [actionIds],
    );
    return r.rows.map((x) => ({ runId: x.run_id as string, actionId: x.action_id as string, actionType: x.action_type as string, members: (x.members as string[]) ?? [] }));
  }

  async insert(runId: string, r: NewDecision): Promise<void> {
    await this.pool.query(INSERT, insertParams(runId, r));
  }
}

// ---------- 路由 ----------

const IdRe = /^\d{1,19}$/;
const Name = z.string().trim().min(1).max(32);
const CreateBody = z.object({
  activityId: z.string().regex(IdRe),
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  note: z.string().trim().max(200).optional(),
  initiator: Name.default("值班风控"),
  idempotencyKey: z.string().min(8).max(128),
});
const ApproveBody = z.object({ approver: Name, exclude: z.array(z.string().max(64)).max(500).default([]) });
const RejectBody = z.object({ approver: Name, reason: z.string().trim().max(200).optional() });
const RevokeAllBody = z.object({ activityId: z.string().regex(IdRe), approver: Name.default("测试清理"), reason: z.string().trim().max(100).default("测试环境清理") });
const ActionsQuery = z.object({ activityId: z.string().regex(IdRe), activeOnly: z.enum(["true", "false"]).default("true") });
const MAX_WINDOW_MS = 24 * 3600_000;

type Params = { Params: { id: string; aid: string } };
const DONE = new Set(["DONE", "ALREADY_DONE"]);

export function initiatorOf(createdBy: string | null): string | null {
  return createdBy?.startsWith("staff:") ? createdBy.slice(6) : null;
}

export function registerRiskJudge(app: FastifyInstance, d: RiskJudgeDeps): void {
  const store = d.store ?? new PgRiskDecisionStore(d.pool);
  const now = d.now ?? Date.now;
  const commands = d.base ? new BigMarketCommandPort(d.base.client) : null;
  const batch = d.base ? new BigMarketRiskBatchPort(d.base.client) : null;
  const off = (reply: FastifyReply) => d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL），风控研判不可用");
  const portFail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof PortError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "INVALID_ARGS" ? 400 : err.code === "PERMISSION_DENIED" ? 403 : 503;
      return d.fail(reply, status, err.message, { code: err.code });
    }
    return d.fail(reply, 502, `调用真实底座失败：${err instanceof Error ? err.message : String(err)}`);
  };

  app.get("/risk/judge/alerts", async (_req, reply) => {
    if (!d.base) return off(reply);
    const raw = await d.redis.lrange(ALERTS_KEY, 0, 19);
    return raw.flatMap((s) => {
      try {
        const a = JSON.parse(s) as StreamAlert;
        return a.activityId && a.signal?.code ? [{ ...a, text: alertText(a) }] : [];
      } catch {
        return [];
      }
    });
  });

  app.post("/risk/judge/runs", async (req, reply) => {
    if (!d.base) return off(reply);
    const body = CreateBody.safeParse(req.body);
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const { activityId, from, to, note, initiator, idempotencyKey } = body.data;
    const span = Date.parse(to) - Date.parse(from);
    if (!(span > 0) || span > MAX_WINDOW_MS) return d.fail(reply, 400, "时间窗要大于 0、不超过 24 小时");
    if (await d.ledger.exhausted()) return d.fail(reply, 429, d.ledger.guard() ?? "今日演示额度已用完");
    if (await d.rateLimited(req, reply, "runs")) return reply;
    const ticketText = `风控台手动研判：活动 ${activityId}，窗口 ${from.slice(11, 19)}～${to.slice(11, 19)}${note ? `；${note}` : ""}`;
    const { run, deduplicated } = await d.runs.create(
      {
        agent: "risk",
        idempotencyKey: `risk-manual-${idempotencyKey}`,
        input: { ticketText, activityId, risk: { activityId, trigger: { kind: "MANUAL", window: { from, to }, note: ticketText.slice(0, 300) } } },
      },
      { createdBy: `staff:${initiator}` },
    );
    if (!deduplicated) {
      await d.queue.enqueue(run.runId);
      await d.runs.markEnqueued(run.runId);
    }
    return reply.code(202).send({ runId: run.runId, status: run.status, deduplicated });
  });

  const briefOf = (report: unknown) => {
    const b = RiskBrief.safeParse(report);
    return b.success ? b.data : null;
  };
  const view = (action: RiskAction, rows: DecisionRow[]) => {
    const st = actionState(action, rows, now());
    return { ...action, state: { status: st.status, signers: st.signers, members: st.members, excluded: st.excluded, lastError: st.lastError, executed: st.executed ? { approver: st.executed.approver, at: st.executed.at, detail: st.executed.resultDetail, message: st.executed.resultMessage } : null } };
  };

  app.get("/risk/judge/runs", async (_req, reply) => {
    if (!d.base) return off(reply);
    const list = await d.runs.listRecentByAgent("risk", 20);
    const decisions = await store.list(list.map((r) => r.runId));
    return list.map((r) => {
      const brief = briefOf(r.report);
      const states = (brief?.actions ?? []).map((a) => actionState(a, decisions.get(r.runId) ?? [], now()).status);
      return {
        runId: r.runId,
        status: r.status,
        source: r.createdBy?.startsWith("alert:") ? "alert" : "manual",
        initiator: initiatorOf(r.createdBy),
        ticket: r.input.ticketText.slice(0, 100),
        activityId: r.input.risk?.activityId ?? null,
        verdict: brief?.verdict ?? null,
        urgency: brief?.urgency ?? null,
        batchSize: brief?.batchSize ?? null,
        pendingActions: states.filter((s) => s === "PENDING" || s === "PARTIAL").length,
        createdAt: r.createdAt,
        finishedAt: r.finishedAt,
      };
    });
  });

  app.get<{ Params: { id: string } }>("/risk/judge/runs/:id", async (req, reply) => {
    if (!d.base) return off(reply);
    const run = await d.runs.get(req.params.id);
    if (!run || run.agent !== "risk") return d.fail(reply, 404, "研判不存在");
    const rows = (await store.list([run.runId])).get(run.runId) ?? [];
    const brief = briefOf(run.report);
    return {
      runId: run.runId,
      status: run.status,
      error: run.error,
      source: run.createdBy?.startsWith("alert:") ? "alert" : "manual",
      initiator: initiatorOf(run.createdBy),
      ticket: run.input.ticketText,
      trigger: run.input.risk?.trigger ?? null,
      activityId: run.input.risk?.activityId ?? null,
      brief: brief ? { ...brief, actions: brief.actions.map((a) => view(a, rows)) } : null,
      decisions: rows,
      stats: run.stats,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
    };
  });

  // 取出研判里的一个处置
  async function actionOf(runId: string, actionId: string) {
    const run = await d.runs.get(runId);
    if (!run || run.agent !== "risk") return { error: [404, "研判不存在"] as const };
    const brief = briefOf(run.report);
    if (!brief) return { error: [409, "研判还没有结论"] as const };
    const action = brief.actions.find((a) => a.actionId === actionId);
    if (!action) return { error: [404, "没有这个处置"] as const };
    const activityId = run.input.risk?.activityId;
    if (!activityId) return { error: [409, "研判缺少活动"] as const };
    return { run, brief, action, activityId };
  }

  app.post<Params>("/risk/judge/runs/:id/actions/:aid/approve", async (req, reply) => {
    if (!d.base || !commands) return off(reply);
    if (await d.rateLimited(req, reply, "approve")) return reply;
    const body = ApproveBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const found = await actionOf(req.params.id, req.params.aid);
    if ("error" in found) return d.fail(reply, found.error![0], found.error![1]);
    const { run, brief, action, activityId } = found;
    const base = d.base;
    const approver = body.data.approver;

    const out = await store.withAction(run.runId, action.actionId, async (tx) => {
      const st = actionState(action, await tx.list(), now());
      const plan = planApproval(action, st, { approver, exclude: body.data.exclude }, initiatorOf(run.createdBy));
      const row = (decision: DecisionKind, extra: Partial<NewDecision> = {}): NewDecision => ({
        actionId: action.actionId, actionType: action.type, decision, approver, members: plan.kind === "error" ? [] : plan.members, excluded: plan.kind === "error" ? [] : plan.excluded,
        idempotencyKey: null, ticketId: null, resultStatus: null, resultMessage: null, resultDetail: null, ...extra,
      });
      if (plan.kind === "error") {
        if (plan.recordExpired) await tx.insert({ ...row("EXPIRED", { approver: "system", resultStatus: "EXPIRED", resultMessage: "超过审批时限，按驳回处理" }) });
        return { status: plan.status, body: { error: true, message: plan.message, code: plan.code } };
      }
      if (plan.kind === "sign") {
        await tx.insert(row("SIGNED", { resultStatus: "WAITING", resultMessage: `已签 ${plan.signers.length}/${action.requiredApprovals}` }));
        return { status: 202, body: { status: "PARTIAL", signers: plan.signers, required: action.requiredApprovals, coSigner: action.coSigner ?? null } };
      }
      // 签够了：按处置类型执行
      const signedBy = plan.signers.join("、");
      if (action.type === "ADD_TO_RISK_LIST") {
        const payload = addPayload(activityId, run.runId, action, plan.members, brief.verdict);
        const key = addKey(action.actionId, plan.members);
        const ticket = issueTicket({ type: ADD_TO_RISK_LIST, idempotencyKey: key, payload, approver: signedBy }, base.ticketSecret);
        try {
          const r = await commands.execute({ type: ADD_TO_RISK_LIST, payload, idempotencyKey: key, approvalTicket: ticket.ticket, dryRun: false, actor: { userId: signedBy, runId: run.runId, stepId: action.actionId } });
          const ok = DONE.has(r.status);
          await tx.insert(row(ok ? "APPROVED" : "FAILED", { idempotencyKey: key, ticketId: ticket.claims.ticketId, resultStatus: r.status, resultMessage: r.message ?? null, resultDetail: r.detail ?? null }));
          return { status: ok ? 200 : 409, body: ok ? { ...r, ticketId: ticket.claims.ticketId, signers: plan.signers } : { error: true, code: r.status, message: r.message ?? "命令网关没有执行", detail: r.detail ?? null } };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await tx.insert(row("FAILED", { idempotencyKey: key, ticketId: ticket.claims.ticketId, resultStatus: "FAILED", resultMessage: message.slice(0, 500) }));
          return { status: -1, err };
        }
      }
      if (action.type === "LINK_RCA") {
        const rep = action.members[0]!;
        const created = await d.runs.create(
          {
            agent: "rca",
            idempotencyKey: `risk-rca-${action.actionId}`,
            input: { ticketText: `风控研判 ${run.runId} 发现配置疑似漏洞：用户 ${rep} 在活动 ${activityId} 的高价值中奖偏多，请排查奖品配置和规则树`, userId: rep, activityId, reportedAt: new Date(now()).toISOString() },
          },
          { createdBy: `risk:${run.runId}` },
        );
        if (!created.deduplicated) {
          await d.queue.enqueue(created.run.runId);
          await d.runs.markEnqueued(created.run.runId);
        }
        await tx.insert(row("APPROVED", { resultStatus: "DONE", resultMessage: "已建 RCA 排查", resultDetail: { rcaRunId: created.run.runId } }));
        return { status: 200, body: { status: "DONE", rcaRunId: created.run.runId, signers: plan.signers } };
      }
      // ADJUST_POLICY：只记录审批结论，策略由风控运营手动调整（Agent 不改准入策略）
      await tx.insert(row("APPROVED", { resultStatus: "RECORDED", resultMessage: "已记录，策略由风控运营手动调整" }));
      return { status: 200, body: { status: "RECORDED", signers: plan.signers } };
    });
    if (out.status === -1) return portFail(reply, (out as { err: unknown }).err);
    return reply.code(out.status).send((out as { body: unknown }).body);
  });

  app.post<Params>("/risk/judge/runs/:id/actions/:aid/reject", async (req, reply) => {
    if (!d.base) return off(reply);
    const body = RejectBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const found = await actionOf(req.params.id, req.params.aid);
    if ("error" in found) return d.fail(reply, found.error![0], found.error![1]);
    const { run, action } = found;
    return store.withAction(run.runId, action.actionId, async (tx) => {
      const st = actionState(action, await tx.list(), now());
      if (st.status !== "PENDING" && st.status !== "PARTIAL") return d.fail(reply, 409, "这个处置已经处理过了", { code: "ALREADY_DECIDED", status: st.status });
      const message = body.data.reason ?? "审批人驳回";
      await tx.insert({ actionId: action.actionId, actionType: action.type, decision: "REJECTED", approver: body.data.approver, members: st.members, excluded: st.excluded, idempotencyKey: null, ticketId: null, resultStatus: "REJECTED", resultMessage: message, resultDetail: null });
      return { status: "REJECTED", message };
    });
  });

  // 撤销：把这个处置写进去的账号从风险名单和策略黑名单里拿掉（还有别的处置的账号保留）
  async function revoke(runId: string, actionId: string, activityId: string, members: string[], approver: string, reason: string) {
    if (!commands || !d.base) throw new Error("没有配置真实底座");
    const payload: RiskListPayload = { activityId, userIds: [...members].sort().join(","), actionId, runId, reason: `撤销：${reason}`.slice(0, 120) };
    const key = actionId === "*" ? `risk-revoke-all-${activityId}-${randomUUID()}` : `risk-revoke-${actionId}`;
    const ticket = issueTicket({ type: REMOVE_FROM_RISK_LIST, idempotencyKey: key, payload, approver }, d.base.ticketSecret);
    const r = await commands.execute({ type: REMOVE_FROM_RISK_LIST, payload, idempotencyKey: key, approvalTicket: ticket.ticket, dryRun: false, actor: { userId: approver, runId, stepId: `revoke-${actionId}` } });
    return { r, key, ticketId: ticket.claims.ticketId };
  }

  app.post<Params>("/risk/judge/runs/:id/actions/:aid/revoke", async (req, reply) => {
    if (!d.base) return off(reply);
    if (await d.rateLimited(req, reply, "approve")) return reply;
    const body = RejectBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const found = await actionOf(req.params.id, req.params.aid);
    if ("error" in found) return d.fail(reply, found.error![0], found.error![1]);
    const { run, action, activityId } = found;
    if (action.type !== "ADD_TO_RISK_LIST") return d.fail(reply, 409, "只有名单处置可以撤销");
    const out = await store.withAction(run.runId, action.actionId, async (tx) => {
      const st = actionState(action, await tx.list(), now());
      if (st.status !== "APPROVED" || !st.executed) return { status: 409, body: { error: true, code: "NOT_EXECUTED", message: st.status === "REVOKED" ? "已经撤销过了" : "这个处置还没执行，不用撤销" } };
      const reason = body.data.reason ?? `审批人 ${body.data.approver} 撤销`;
      try {
        const { r, key, ticketId } = await revoke(run.runId, action.actionId, activityId, st.executed.members, body.data.approver, reason);
        const ok = DONE.has(r.status);
        if (ok) await tx.insert({ actionId: action.actionId, actionType: action.type, decision: "REVOKED", approver: body.data.approver, members: st.executed.members, excluded: [], idempotencyKey: key, ticketId, resultStatus: r.status, resultMessage: r.message ?? reason, resultDetail: r.detail ?? null });
        return { status: ok ? 200 : 409, body: ok ? r : { error: true, code: r.status, message: r.message ?? "命令网关没有执行" } };
      } catch (err) {
        return { status: -1, err };
      }
    });
    if (out.status === -1) return portFail(reply, (out as { err: unknown }).err);
    return reply.code(out.status).send((out as { body: unknown }).body);
  });

  app.post("/risk/judge/revoke-all", async (req, reply) => {
    if (!d.base || !batch) return off(reply);
    if (await d.rateLimited(req, reply, "approve")) return reply;
    const body = RevokeAllBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    try {
      const active = await batch.riskActions(body.data.activityId, true);
      const users = [...new Set(active.map((a) => a.userId))];
      if (users.length === 0) return { status: "DONE", revoked: 0 };
      const { r, key, ticketId } = await revoke("-", "*", body.data.activityId, users, body.data.approver, body.data.reason);
      if (DONE.has(r.status)) {
        // 研判详情里的状态跟着变：对应的处置记一条撤销
        for (const x of await store.runsOfActions([...new Set(active.map((a) => a.actionId))])) {
          await store.insert(x.runId, { actionId: x.actionId, actionType: x.actionType, decision: "REVOKED", approver: body.data.approver, members: x.members, excluded: [], idempotencyKey: key, ticketId, resultStatus: r.status, resultMessage: body.data.reason, resultDetail: null });
        }
      }
      return { ...r, revoked: users.length };
    } catch (err) {
      return portFail(reply, err);
    }
  });

  app.post("/risk/judge/probe-draw", async (req, reply) => {
    if (!d.base) return off(reply);
    if (await d.rateLimited(req, reply, "inject")) return reply;
    const body = z.object({ userId: z.string().regex(/^[A-Za-z0-9_]{3,32}$/) }).safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, "用户 ID 只能是 3-32 位字母、数字、下划线");
    try {
      return await d.base.client.request("POST", "/agent/v1/demo/probe-draw", body.data, 30_000);
    } catch (err) {
      return portFail(reply, err);
    }
  });

  app.get("/risk/judge/actions", async (req, reply) => {
    if (!batch) return off(reply);
    const q = ActionsQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    try {
      return await batch.riskActions(q.data.activityId, q.data.activeOnly === "true");
    } catch (err) {
      return portFail(reply, err);
    }
  });
}
