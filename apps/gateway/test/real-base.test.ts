import { createHmac } from "node:crypto";
import { AgentAdapterClient, payloadHash } from "@marketpilot/adapter-big-market";
import type { RunRepo } from "@marketpilot/worker";
import Fastify, { type FastifyReply } from "fastify";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerRealBase } from "../src/real-base.js";

// 审批接口：gateway 签发绑定参数哈希的票据交给命令网关；仿真底座的 run 不能执行真实动作
const payload = { userId: "mp_u1", activityId: "100301", orderId: "o1", awardId: "101" };
const report = {
  verdict: "ROOT_CAUSE_FOUND",
  rootCause: { stage: "S7", code: "AWARD_TASK_STUCK", summary: "卡住" },
  evidence: [],
  confidence: "high",
  actions: [
    { type: "RESTORE_AWARD_CONSUMER", risk: "low", needsApproval: false },
    { type: "REISSUE_AWARD", risk: "high", needsApproval: true, payload, idempotencyKey: "reissue:o1:101" },
  ],
  unknowns: [],
};

function build(datasetId: string | null) {
  const app = Fastify();
  const queries: unknown[][] = [];
  const pool = { query: vi.fn(async (_sql: string, params: unknown[]) => (queries.push(params), { rows: [], rowCount: 1 })) } as unknown as pg.Pool;
  const runs = { get: vi.fn(async () => ({ runId: "run_1", datasetId, report })) } as unknown as RunRepo;
  registerRealBase(app, {
    pool,
    runs,
    base: { client: new AgentAdapterClient({ baseUrl: "http://adapter.test", token: "tk" }), ticketSecret: "s3cret" },
    fail: (reply: FastifyReply, status: number, message: string) => reply.code(status).send({ error: true, message }),
    rateLimited: async () => false,
  });
  return { app, queries };
}

afterEach(() => vi.unstubAllGlobals());

describe("真实底座审批接口", () => {
  it("批准：签发绑定 payload 哈希的票据，命令网关返回 DONE 并记审批", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: "DONE", idempotencyKey: "reissue:o1:101", message: "补发完成" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { app, queries } = build(null);
    const res = await app.inject({ method: "POST", url: "/runs/run_1/actions/1/approve", payload: { approver: "值班运营" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "DONE" });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://adapter.test/agent/v1/commands");
    const cmd = JSON.parse(String(init.body)) as { approvalTicket: string; dryRun: boolean; idempotencyKey: string; payload: Record<string, string> };
    expect(cmd.dryRun).toBe(false);
    expect(cmd.payload).toEqual(payload);
    const [head, sig] = cmd.approvalTicket.split(".");
    expect(createHmac("sha256", "s3cret").update(head!).digest("base64url")).toBe(sig);
    const claims = JSON.parse(Buffer.from(head!, "base64url").toString("utf8")) as Record<string, string>;
    expect(claims).toMatchObject({ type: "REISSUE_AWARD", idempotencyKey: "reissue:o1:101", approver: "值班运营", payloadHash: payloadHash(payload) });
    expect(queries[0]).toContain("APPROVED");
  });

  it("不需要审批的动作、仿真底座的 run 都不能执行", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const real = build(null);
    expect((await real.app.inject({ method: "POST", url: "/runs/run_1/actions/0/approve", payload: {} })).statusCode).toBe(409);
    const fake = build("ds_1");
    expect((await fake.app.inject({ method: "POST", url: "/runs/run_1/actions/1/approve", payload: {} })).statusCode).toBe(409);
  });

  it("命令网关拒绝（例如票据不对）映射成 403", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "PERMISSION_DENIED", message: "票据签名不对" }), { status: 403 })));
    const { app } = build(null);
    const res = await app.inject({ method: "POST", url: "/runs/run_1/actions/1/approve", payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ message: "票据签名不对" });
  });
});

// 一键降级：运营点一下就签一张绑定参数的票，命令网关执行；状态只读 agent-adapter 的窗口表
describe("一键降级", () => {
  const status = { degraded: true, maxSeconds: 300, now: "2026-12-09T04:00:00Z", windowId: 7, reason: "止损", openedBy: "值班运营", remainingSec: 300 };

  function adapter(commandResult: Record<string, unknown>) {
    const calls: { url: string; body: Record<string, unknown> | null }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null });
      const body = url.endsWith("/agent/v1/degrade") ? status : commandResult;
      return new Response(JSON.stringify(body), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return calls;
  }

  it("降级：签发 DEGRADE_ON 票据，参数只有原因；返回命令结果和最新状态", async () => {
    const calls = adapter({ status: "DONE", idempotencyKey: "degrade:on:x", message: "已降级" });
    const { app } = build(null);
    const res = await app.inject({ method: "POST", url: "/ops/degrade", payload: { reason: " 发奖金额配错 ", operator: "值班运营" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "DONE", state: { degraded: true, windowId: 7 } });

    const cmd = calls[0]!.body as { type: string; idempotencyKey: string; payload: Record<string, string>; approvalTicket: string; dryRun: boolean };
    expect(calls[0]!.url).toBe("http://adapter.test/agent/v1/commands");
    expect(cmd.type).toBe("DEGRADE_ON");
    expect(cmd.dryRun).toBe(false);
    expect(cmd.idempotencyKey).toMatch(/^degrade:on:/);
    expect(cmd.payload).toEqual({ reason: "发奖金额配错" });
    const claims = JSON.parse(Buffer.from(cmd.approvalTicket.split(".")[0]!, "base64url").toString("utf8")) as Record<string, string>;
    expect(claims).toMatchObject({ type: "DEGRADE_ON", idempotencyKey: cmd.idempotencyKey, approver: "值班运营", payloadHash: payloadHash({ reason: "发奖金额配错" }) });
  });

  it("每次点击都是新的幂等键", async () => {
    const calls = adapter({ status: "REJECTED", idempotencyKey: "k", message: "已经在降级中" });
    const { app } = build(null);
    await app.inject({ method: "POST", url: "/ops/degrade", payload: { reason: "a" } });
    await app.inject({ method: "POST", url: "/ops/degrade", payload: { reason: "a" } });
    const keys = calls.filter((c) => c.url.endsWith("/commands")).map((c) => c.body?.["idempotencyKey"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("降级必须写原因", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const { app } = build(null);
    expect((await app.inject({ method: "POST", url: "/ops/degrade", payload: { reason: "  " } })).statusCode).toBe(400);
  });

  it("恢复：签发 DEGRADE_OFF 票据，参数是窗口编号", async () => {
    const calls = adapter({ status: "DONE", idempotencyKey: "degrade:off:7:x", message: "已恢复" });
    const { app } = build(null);
    const res = await app.inject({ method: "POST", url: "/ops/degrade/restore", payload: { windowId: 7 } });
    expect(res.statusCode).toBe(200);
    const cmd = calls[0]!.body as { type: string; idempotencyKey: string; payload: Record<string, string> };
    expect(cmd.type).toBe("DEGRADE_OFF");
    expect(cmd.idempotencyKey).toMatch(/^degrade:off:7:/);
    expect(cmd.payload).toEqual({ windowId: "7" });
  });

  it("没有配置真实底座时 404", async () => {
    const app = Fastify();
    registerRealBase(app, {
      pool: {} as pg.Pool,
      runs: {} as RunRepo,
      base: null,
      fail: (reply: FastifyReply, s: number, message: string) => reply.code(s).send({ error: true, message }),
      rateLimited: async () => false,
    });
    expect((await app.inject({ method: "GET", url: "/ops/degrade" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/ops/degrade", payload: { reason: "a" } })).statusCode).toBe(404);
  });
});
