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
