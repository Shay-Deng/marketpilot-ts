import { AgentAdapterClient } from "@marketpilot/adapter-big-market";
import Fastify, { type FastifyReply } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerRiskPlatform } from "../src/risk-platform.js";

// 风控研判数据面：行为剧本只收 R1–R5；中台接口做参数校验后透传；没配底座时 404
function build(configured = true) {
  const app = Fastify();
  registerRiskPlatform(app, {
    base: configured ? { client: new AgentAdapterClient({ baseUrl: "http://adapter.test", token: "tk" }), ticketSecret: "s" } : null,
    fail: (reply: FastifyReply, status: number, message: string) => reply.code(status).send({ error: true, message }),
    rateLimited: async () => false,
  });
  return app;
}

function stub(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe("风控研判数据面", () => {
  it("行为剧本只收 R1–R5，F 剧本走 /base/inject", async () => {
    const fn = stub(200, {});
    const res = await build().inject({ method: "POST", url: "/risk/inject", payload: { scenario: "F7" } });
    expect(res.statusCode).toBe(400);
    expect(fn).not.toHaveBeenCalled();
  });

  it("注入 R1：把剧本和 seed 交给 agent-adapter，带上标题", async () => {
    const fn = stub(200, { scenario: "R1", targetUserId: "r1_x_g01", activityId: "100301", ticketText: "告警", expected: { verdict: "GANG_REENTRY" }, reportedAt: "2026-12-07T01:02:40Z", notes: { changeSeq: { from: 1, to: 18 } } });
    const res = await build().inject({ method: "POST", url: "/risk/inject", payload: { scenario: "R1", seed: 7 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ scenario: "R1", seed: 7, title: "团伙换号回来" });
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://adapter.test/agent/v1/inject");
    expect(JSON.parse(String(init.body))).toEqual({ scenario: "R1", seed: 7 });
  });

  it("增量拉变更：sinceSeq 校验后透传，不合契约的返回值变 503", async () => {
    const fn = stub(200, { changes: [], nextSeq: 18, latestSeq: 18, dataAsOf: "2026-12-07T01:02:45Z" });
    const ok = await build().inject({ method: "GET", url: "/risk/changes?sinceSeq=18" });
    expect(ok.json()).toMatchObject({ nextSeq: 18 });
    expect((fn.mock.calls[0] as unknown as [string])[0]).toBe("http://adapter.test/agent/v1/risk-platform/changes?sinceSeq=18&limit=200");
    expect((await build().inject({ method: "GET", url: "/risk/changes?sinceSeq=-1" })).statusCode).toBe(400);
    stub(200, { changes: "oops" });
    expect((await build().inject({ method: "GET", url: "/risk/changes" })).statusCode).toBe(503);
  });

  it("没有画像映射成 404；mock 只允许 revoke / expire", async () => {
    stub(404, { code: "NOT_FOUND", message: "中台没有这个主体在 MARKETING 场景的画像" });
    expect((await build().inject({ method: "GET", url: "/risk/profiles?subjectValue=nobody" })).statusCode).toBe(404);
    const fn = stub(200, { op: "REVOKE", seq: 48 });
    expect((await build().inject({ method: "POST", url: "/risk/mock/delete", payload: { subjectValue: "u1" } })).statusCode).toBe(404);
    const res = await build().inject({ method: "POST", url: "/risk/mock/revoke", payload: { subjectValue: "u1" } });
    expect(res.json()).toEqual({ op: "REVOKE", seq: 48 });
    expect(JSON.parse(String((fn.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ subjectType: "ACCOUNT", subjectValue: "u1", scene: "MARKETING" });
  });

  it("没配真实底座：状态里说明，接口 404", async () => {
    const app = build(false);
    expect((await app.inject({ method: "GET", url: "/risk/status" })).json()).toMatchObject({ configured: false });
    expect((await app.inject({ method: "GET", url: "/risk/changes" })).statusCode).toBe(404);
  });
});
