import { createHmac } from "node:crypto";
import { AgentAdapterClient, payloadHash } from "@marketpilot/adapter-big-market";
import type { RiskAction } from "@marketpilot/contracts";
import Fastify, { type FastifyReply } from "fastify";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actionState,
  addKey,
  addPayload,
  type DecisionRow,
  type NewDecision,
  planApproval,
  registerRiskJudge,
  type RiskDecisionStore,
} from "../src/risk-judge.js";

// 风控研判的处置审批（plan-phase2.md M16）：会签、勾掉账号、超时、发起人不能自批、执行失败可重审、撤销
const NOW = Date.parse("2026-12-06T10:00:00Z");
const action = (over: Partial<RiskAction> = {}): RiskAction => ({
  actionId: "ra_x_1",
  type: "ADD_TO_RISK_LIST",
  needsApproval: true,
  summary: "把 3 个有群体证据的账号加入本活动风险名单",
  members: ["u_b", "u_a", "u_c"],
  memberReasons: { u_a: "和 u_b 共用设备", u_b: "和 u_a 共用设备", u_c: "中台团伙 g1" },
  requiredApprovals: 1,
  expiresAt: "2026-12-06T10:30:00Z",
  evidenceIds: ["ev_0001"],
  ...over,
});
const row = (decision: DecisionRow["decision"], approver: string, extra: Partial<DecisionRow> = {}): DecisionRow => ({
  actionId: "ra_x_1", actionType: "ADD_TO_RISK_LIST", decision, approver, members: ["u_a", "u_b"], excluded: ["u_c"],
  idempotencyKey: null, ticketId: null, resultStatus: null, resultMessage: null, resultDetail: null, at: "2026-12-06T09:59:00Z", ...extra,
});

describe("审批状态机", () => {
  it("单签：勾掉的账号不执行，剩下的执行", () => {
    const a = action();
    const p = planApproval(a, actionState(a, [], NOW), { approver: "王审批", exclude: ["u_c"] }, "李发起");
    expect(p).toMatchObject({ kind: "execute", members: ["u_b", "u_a"], excluded: ["u_c"], signers: ["王审批"] });
  });

  it("发起人不能自批；勾掉全部或勾不存在的账号都拒绝", () => {
    const a = action();
    const st = actionState(a, [], NOW);
    expect(planApproval(a, st, { approver: "李发起", exclude: [] }, "李发起")).toMatchObject({ kind: "error", code: "SELF_APPROVAL" });
    expect(planApproval(a, st, { approver: "王", exclude: ["u_a", "u_b", "u_c"] }, null)).toMatchObject({ kind: "error", code: "EMPTY_MEMBERS" });
    expect(planApproval(a, st, { approver: "王", exclude: ["u_z"] }, null)).toMatchObject({ kind: "error", code: "UNKNOWN_MEMBER" });
  });

  it("会签：第一个签字锁定成员；同一人不能签两次；必须有计划负责人", () => {
    const a = action({ requiredApprovals: 2, coSigner: "张负责人" });
    const first = planApproval(a, actionState(a, [], NOW), { approver: "王审批", exclude: ["u_c"] }, null);
    expect(first).toMatchObject({ kind: "sign", signers: ["王审批"] });
    const st = actionState(a, [row("SIGNED", "王审批")], NOW);
    expect(st.status).toBe("PARTIAL");
    expect(planApproval(a, st, { approver: "王审批", exclude: [] }, null)).toMatchObject({ code: "DUPLICATE_SIGNER" });
    expect(planApproval(a, st, { approver: "赵路人", exclude: [] }, null)).toMatchObject({ code: "COSIGNER_REQUIRED" });
    // 第二个签字的勾选不再生效，沿用第一个签字锁定的成员
    expect(planApproval(a, st, { approver: "张负责人", exclude: ["u_a"] }, null)).toMatchObject({ kind: "execute", members: ["u_a", "u_b"], signers: ["王审批", "张负责人"] });
  });

  it("超时按驳回；执行失败后可以改选成员重新审批；已执行 / 撤销后不能再批", () => {
    const a = action();
    const late = actionState(a, [], Date.parse("2026-12-06T10:31:00Z"));
    expect(late.status).toBe("EXPIRED");
    expect(planApproval(a, late, { approver: "王", exclude: [] }, null)).toMatchObject({ code: "EXPIRED", recordExpired: true });

    const failed = actionState(a, [row("FAILED", "王", { resultMessage: "黑名单装不下" })], NOW);
    expect(failed).toMatchObject({ status: "PENDING", lastError: "黑名单装不下", members: a.members });
    expect(actionState(a, [row("APPROVED", "王")], NOW).status).toBe("APPROVED");
    expect(actionState(a, [row("APPROVED", "王"), row("REVOKED", "王")], NOW).status).toBe("REVOKED");
    expect(planApproval(a, actionState(a, [row("REJECTED", "王")], NOW), { approver: "赵", exclude: [] }, null)).toMatchObject({ code: "ALREADY_DECIDED" });
  });

  it("payload 值全是字符串、账号排好序；幂等键随成员变化", () => {
    const a = action();
    const p = addPayload("100301", "run_1", a, ["u_b", "u_a"], "GANG_REENTRY");
    expect(p.userIds).toBe("u_a,u_b");
    expect(JSON.parse(p["memberReasons"]!)).toEqual({ u_a: "和 u_b 共用设备", u_b: "和 u_a 共用设备" });
    expect(Object.values(p).every((v) => typeof v === "string")).toBe(true);
    expect(addKey("ra_x_1", ["u_b", "u_a"])).toBe(addKey("ra_x_1", ["u_a", "u_b"]));
    expect(addKey("ra_x_1", ["u_a"])).not.toBe(addKey("ra_x_1", ["u_a", "u_b"]));
  });
});

// ---------- 路由 ----------

class MemStore implements RiskDecisionStore {
  rows = new Map<string, DecisionRow[]>();
  async list(runIds: string[]) {
    return new Map(runIds.map((id) => [id, this.rows.get(id) ?? []]));
  }
  async withAction<T>(runId: string, _aid: string, fn: (tx: { list(): Promise<DecisionRow[]>; insert(r: NewDecision): Promise<void> }) => Promise<T>) {
    return fn({ list: async () => this.rows.get(runId) ?? [], insert: async (r) => this.insert(runId, r) });
  }
  async runsOfActions() {
    return [];
  }
  async insert(runId: string, r: NewDecision) {
    this.rows.set(runId, [...(this.rows.get(runId) ?? []), { ...r, at: new Date(NOW).toISOString() }]);
  }
}

function build(a: RiskAction, createdBy = "staff:李发起") {
  const app = Fastify();
  const store = new MemStore();
  const brief = {
    verdict: "GANG_REENTRY", batchRef: "ev_batch", batchSize: 3, evidence: [], actions: [a], confidence: "high", urgency: "P1", urgencyReason: "x",
    unknowns: [], summary: "s", hypotheses: [], validation: { passed: true, issues: [], downgraded: false, rewrites: 0 },
  };
  const run = { runId: "run_1", agent: "risk", status: "SUCCEEDED", createdBy, report: brief, input: { ticketText: "t", risk: { activityId: "100301", trigger: { kind: "MANUAL", window: { from: "2026-12-06T09:00:00Z", to: "2026-12-06T09:30:00Z" }, note: "" } } } };
  const runs = { get: vi.fn(async () => run), create: vi.fn(async () => ({ run: { runId: "run_rca", status: "PENDING" }, deduplicated: false })), markEnqueued: vi.fn(), listRecentByAgent: vi.fn(async () => [run]) };
  registerRiskJudge(app, {
    pool: {} as pg.Pool,
    redis: { lrange: async () => [] },
    runs: runs as never,
    queue: { enqueue: vi.fn() } as never,
    ledger: { exhausted: async () => false, guard: () => null } as never,
    base: { client: new AgentAdapterClient({ baseUrl: "http://adapter.test", token: "tk" }), ticketSecret: "s3cret" },
    store,
    now: () => NOW,
    fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => reply.code(status).send({ error: true, message, ...extra }),
    rateLimited: async () => false,
  });
  return { app, store, runs };
}

afterEach(() => vi.unstubAllGlobals());

describe("研判处置审批接口", () => {
  it("会签两次才执行：票据绑定 payload 哈希，命令网关只收到一次", async () => {
    const fetchMock = vi.fn(async (_u: string, init: RequestInit) => {
      const cmd = JSON.parse(String(init.body)) as { idempotencyKey: string };
      return new Response(JSON.stringify({ status: "DONE", idempotencyKey: cmd.idempotencyKey, message: "已写入" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { app, store } = build(action({ requiredApprovals: 2, coSigner: "张负责人" }));
    const url = "/risk/judge/runs/run_1/actions/ra_x_1/approve";
    const r1 = await app.inject({ method: "POST", url, payload: { approver: "王审批", exclude: ["u_c"] } });
    expect(r1.statusCode).toBe(202);
    expect(fetchMock).not.toHaveBeenCalled();
    const r2 = await app.inject({ method: "POST", url, payload: { approver: "张负责人" } });
    expect(r2.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const cmd = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as { type: string; approvalTicket: string; payload: Record<string, string> };
    expect(cmd.type).toBe("ADD_TO_RISK_LIST");
    expect(cmd.payload["userIds"]).toBe("u_a,u_b");
    const [head, sig] = cmd.approvalTicket.split(".");
    expect(createHmac("sha256", "s3cret").update(head!).digest("base64url")).toBe(sig);
    const claims = JSON.parse(Buffer.from(head!, "base64url").toString("utf8")) as Record<string, string>;
    expect(claims).toMatchObject({ type: "ADD_TO_RISK_LIST", approver: "王审批、张负责人", payloadHash: payloadHash(cmd.payload) });
    expect(store.rows.get("run_1")!.map((r) => r.decision)).toEqual(["SIGNED", "APPROVED"]);

    const again = await app.inject({ method: "POST", url, payload: { approver: "赵" } });
    expect(again.statusCode).toBe(409);
  });

  it("发起人自批被拒；命令网关拒绝记 FAILED，之后可以重审", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ status: "REJECTED", idempotencyKey: "k", message: "黑名单规则装不下这么多账号" }), { status: 200 })));
    const { app, store } = build(action());
    const url = "/risk/judge/runs/run_1/actions/ra_x_1/approve";
    expect((await app.inject({ method: "POST", url, payload: { approver: "李发起" } })).statusCode).toBe(403);
    const r = await app.inject({ method: "POST", url, payload: { approver: "王审批" } });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ message: "黑名单规则装不下这么多账号" });
    expect(store.rows.get("run_1")!.map((x) => x.decision)).toEqual(["FAILED"]);
    const detail = await app.inject({ method: "GET", url: "/risk/judge/runs/run_1" });
    expect(detail.json().brief.actions[0].state).toMatchObject({ status: "PENDING", lastError: "黑名单规则装不下这么多账号" });
  });

  it("联动 RCA：批准后以代表用户建 RCA run", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const { app, runs } = build(action({ type: "LINK_RCA", members: ["u_rep"], memberReasons: {} }), "alert:RISK_HIGH_WIN_RATE");
    const r = await app.inject({ method: "POST", url: "/risk/judge/runs/run_1/actions/ra_x_1/approve", payload: { approver: "王审批" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ rcaRunId: "run_rca" });
    expect((runs.create.mock.calls as unknown as unknown[][])[0]![0]).toMatchObject({ agent: "rca", input: { userId: "u_rep", activityId: "100301" } });
  });

  it("撤销：只撤已执行的名单，用执行时的成员", async () => {
    const fetchMock = vi.fn(async (_u: string, init: RequestInit) => {
      const cmd = JSON.parse(String(init.body)) as { idempotencyKey: string };
      return new Response(JSON.stringify({ status: "DONE", idempotencyKey: cmd.idempotencyKey }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { app, store } = build(action());
    const base = "/risk/judge/runs/run_1/actions/ra_x_1";
    expect((await app.inject({ method: "POST", url: `${base}/revoke`, payload: { approver: "王" } })).statusCode).toBe(409);
    await app.inject({ method: "POST", url: `${base}/approve`, payload: { approver: "王审批", exclude: ["u_b"] } });
    const r = await app.inject({ method: "POST", url: `${base}/revoke`, payload: { approver: "王审批", reason: "误伤" } });
    expect(r.statusCode).toBe(200);
    const cmd = JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)) as { type: string; payload: Record<string, string> };
    expect(cmd).toMatchObject({ type: "REMOVE_FROM_RISK_LIST", payload: { userIds: "u_a,u_c", actionId: "ra_x_1" } });
    expect(store.rows.get("run_1")!.map((x) => x.decision)).toEqual(["APPROVED", "REVOKED"]);
  });

  it("手动发起：时间窗超过 24 小时拒绝；正常时建 risk run 并记发起人", async () => {
    const { app, runs } = build(action());
    const bad = await app.inject({ method: "POST", url: "/risk/judge/runs", payload: { activityId: "100301", from: "2026-12-04T00:00:00Z", to: "2026-12-06T00:00:00Z", idempotencyKey: "k-12345678" } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: "POST", url: "/risk/judge/runs", payload: { activityId: "100301", from: "2026-12-06T09:00:00Z", to: "2026-12-06T09:30:00Z", initiator: "李发起", idempotencyKey: "k-12345678" } });
    expect(ok.statusCode).toBe(202);
    expect((runs.create.mock.calls as unknown as unknown[][])[0]).toMatchObject([{ agent: "risk", input: { risk: { activityId: "100301", trigger: { kind: "MANUAL" } } } }, { createdBy: "staff:李发起" }]);
  });
});
