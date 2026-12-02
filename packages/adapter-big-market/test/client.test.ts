import { PortError } from "@marketpilot/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentAdapterClient } from "../src/client.js";
import { BigMarketCommandPort } from "../src/command-port.js";
import { createBigMarketReadPort } from "../src/read-port.js";

const client = new AgentAdapterClient({ baseUrl: "http://adapter.test/", token: "tk" });

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe("agent-adapter 客户端", () => {
  it("带令牌请求读接口，返回值过契约校验", async () => {
    const fn = mockFetch(200, { dataAsOf: "2026-12-02T10:00:00Z", events: [] });
    const port = createBigMarketReadPort(client);
    const r = await port.getOpsEvents({ activityId: "100301", window: { from: "2026-12-02T09:00:00Z", to: "2026-12-02T10:00:00Z" } });
    expect(r.events).toEqual([]);
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://adapter.test/agent/v1/read/getOpsEvents");
    expect((init.headers as Record<string, string>)["x-agent-token"]).toBe("tk");
  });

  it("错误码按 PortErrorCode 映射，未知错误算瞬时错误", async () => {
    mockFetch(404, { code: "NOT_FOUND", message: "没有这个用户" });
    await expect(client.request("GET", "/x")).rejects.toMatchObject({ code: "NOT_FOUND", message: "没有这个用户" });
    mockFetch(401, { error: "unauthorized" });
    await expect(client.request("GET", "/x")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    mockFetch(500, "<html>boom</html>");
    await expect(client.request("GET", "/x")).rejects.toMatchObject({ code: "TRANSIENT" });
  });

  it("网络不通算瞬时错误", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    const err = await client.request("GET", "/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PortError);
    expect((err as PortError).code).toBe("TRANSIENT");
  });

  it("返回值不符合契约时当瞬时错误，不把半截数据交给模型", async () => {
    mockFetch(200, { dataAsOf: "not-a-date", events: "oops" });
    const port = createBigMarketReadPort(client);
    await expect(port.getOpsEvents({ activityId: "1", window: { from: "2026-12-02T09:00:00Z", to: "2026-12-02T10:00:00Z" } })).rejects.toMatchObject({ code: "TRANSIENT" });
  });

  it("命令端口解析 Java 侧结果", async () => {
    mockFetch(200, { status: "DONE", idempotencyKey: "reissue:o1:101", message: "补发完成", detail: { awardState: "completed" } });
    const r = await new BigMarketCommandPort(client).execute({
      type: "REISSUE_AWARD",
      payload: { orderId: "o1" },
      idempotencyKey: "reissue:o1:101",
      dryRun: false,
      approvalTicket: "t",
      actor: { userId: "u", runId: "r", stepId: "s" },
    });
    expect(r).toEqual({ status: "DONE", idempotencyKey: "reissue:o1:101", message: "补发完成", detail: { awardState: "completed" } });
  });
});
