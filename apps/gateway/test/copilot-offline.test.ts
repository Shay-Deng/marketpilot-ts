import { createHmac } from "node:crypto";
import { AgentAdapterClient, payloadHash } from "@marketpilot/adapter-big-market";
import type { ModelLedger, RunQueue, RunRepo } from "@marketpilot/worker";
import Fastify, { type FastifyReply } from "fastify";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerCopilot } from "../src/copilot.js";

// 下线 Copilot 建的活动（design.md §运行中活动的变更分级：冻结项要改就下线旧活动、重建新活动）：
// 先试执行出审批卡 → 人批准 → gateway 签票据 → 命令网关验票、按幂等键执行；审批记到建这个活动的 Copilot 会话上
const HASH = "a".repeat(64);
const managedList = [{ activityId: 900001, strategyId: 900001, state: "ACTIVE", configHash: HASH, drift: null, createdBy: "演示审批人", runId: "run_cp1", createdAt: "2026-12-07T06:00:00Z" }];

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

// 按地址路由的假 agent-adapter；commands 返回值可按用例改
function adapter(opts: { activity?: Record<string, unknown>; command?: (body: Record<string, unknown>) => [number, unknown] } = {}) {
  const calls: Call[] = [];
  const activity = opts.activity ?? { activityId: 900001, configHash: HASH, managed: true, state: "ACTIVE", rows: {} };
  const command =
    opts.command ??
    ((b) => [200, { status: b["dryRun"] ? "ACCEPTED" : "DONE", idempotencyKey: b["idempotencyKey"], message: `${b["dryRun"] ? "试执行通过" : "已生效"}：下线活动 900001（状态改为 close，配置行保留）` }]);
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const path = url.replace("http://adapter.test", "");
    calls.push({ method: init?.method ?? "GET", url: path, body });
    if (path === "/agent/v1/copilot/activities/900001") return new Response(JSON.stringify(activity), { status: 200 });
    if (path === "/agent/v1/copilot/activities") return new Response(JSON.stringify(managedList), { status: 200 });
    if (path === "/agent/v1/commands") {
      const [status, res] = command(body!);
      return new Response(JSON.stringify(res), { status });
    }
    return new Response(JSON.stringify({ code: "NOT_FOUND", message: "没有" }), { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

function build() {
  const app = Fastify();
  const queries: { sql: string; params: unknown[] }[] = [];
  const pool = { query: vi.fn(async (sql: string, params: unknown[]) => (queries.push({ sql, params }), { rows: [], rowCount: 1 })) } as unknown as pg.Pool;
  registerCopilot(app, {
    pool,
    runs: {} as RunRepo,
    queue: {} as RunQueue,
    ledger: {} as ModelLedger,
    base: { client: new AgentAdapterClient({ baseUrl: "http://adapter.test", token: "tk" }), ticketSecret: "s3cret" },
    fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => reply.code(status).send({ error: true, message, ...extra }),
    rateLimited: async () => false,
  });
  return { app, queries };
}

afterEach(() => vi.unstubAllGlobals());

describe("下线 Copilot 建的活动", () => {
  it("预览：按底座当前配置哈希试执行，不签票据，返回审批卡", async () => {
    const calls = adapter();
    const { app, queries } = build();
    const res = await app.inject({ method: "POST", url: "/copilot/activities/900001/offline/preview" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      card: {
        commandType: "ROLLBACK_STRATEGY_CONFIG",
        idempotencyKey: "copilot-rollback-900001",
        payload: { activityId: "900001", expectedConfigHash: HASH },
      },
      dryRun: { status: "ACCEPTED" },
    });
    const cmd = calls.find((c) => c.url === "/agent/v1/commands")!.body!;
    expect(cmd["dryRun"]).toBe(true);
    expect(cmd["approvalTicket"]).toBeUndefined();
    expect(queries).toHaveLength(0);
  });

  it("预览：不是 Copilot 建的、已经下线的活动直接拒绝，不发命令", async () => {
    let calls = adapter({ activity: { activityId: 900001, configHash: HASH, managed: false, rows: {} } });
    let res = await build().app.inject({ method: "POST", url: "/copilot/activities/900001/offline/preview" });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("不是 Copilot 建的");
    expect(calls.some((c) => c.url === "/agent/v1/commands")).toBe(false);

    calls = adapter({ activity: { activityId: 900001, configHash: HASH, managed: true, state: "CLOSED", rows: {} } });
    res = await build().app.inject({ method: "POST", url: "/copilot/activities/900001/offline/preview" });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("已经下线");
    expect(calls.some((c) => c.url === "/agent/v1/commands")).toBe(false);
  });

  it("批准：票据绑定审批卡上的 payload，命令网关执行，审批记到建活动的会话上", async () => {
    const calls = adapter();
    const { app, queries } = build();
    const res = await app.inject({ method: "POST", url: "/copilot/activities/900001/offline", payload: { approver: "值班运营", expectedConfigHash: HASH } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "DONE", idempotencyKey: "copilot-rollback-900001" });

    const cmd = calls.find((c) => c.url === "/agent/v1/commands")!.body as { approvalTicket: string; dryRun: boolean; payload: Record<string, string> };
    expect(cmd.dryRun).toBe(false);
    expect(cmd.payload).toEqual({ activityId: "900001", expectedConfigHash: HASH });
    const [head, sig] = cmd.approvalTicket.split(".");
    expect(createHmac("sha256", "s3cret").update(head!).digest("base64url")).toBe(sig);
    const claims = JSON.parse(Buffer.from(head!, "base64url").toString("utf8")) as Record<string, string>;
    expect(claims).toMatchObject({ type: "ROLLBACK_STRATEGY_CONFIG", idempotencyKey: "copilot-rollback-900001", approver: "值班运营", payloadHash: payloadHash(cmd.payload) });

    const decision = queries.find((q) => q.sql.includes("copilot_decision"))!;
    expect(decision.params.slice(0, 5)).toEqual(["run_cp1", "OFFLINE", "APPROVE", "值班运营", "copilot-rollback-900001"]);
    expect(decision.params[5]).toBe(claims["ticketId"]);
  });

  it("命令网关拒绝（例如审批期间配置被改过）返回 409，并留痕", async () => {
    adapter({ command: (b) => [200, { status: "REJECTED", idempotencyKey: b["idempotencyKey"], message: "配置已经变了（版本不一致），请重新读取后再提交" }] });
    const { app, queries } = build();
    const res = await app.inject({ method: "POST", url: "/copilot/activities/900001/offline", payload: { approver: "值班运营", expectedConfigHash: HASH } });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("版本不一致");
    expect(queries.some((q) => q.sql.includes("copilot_decision"))).toBe(true);
  });

  it("参数不合法返回 400，不碰底座", async () => {
    const calls = adapter();
    const { app } = build();
    expect((await app.inject({ method: "POST", url: "/copilot/activities/abc/offline/preview" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/copilot/activities/900001/offline", payload: { approver: "值班运营", expectedConfigHash: "xyz" } })).statusCode).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
