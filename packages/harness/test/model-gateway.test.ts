import { describe, expect, it } from "vitest";
import { z } from "zod";
import { endpointsFromEnv, ModelError, OpenAiCompatibleGateway, parseJsonLoose } from "../src/model/gateway.js";

const fn = { name: "pick", description: "选一个", schema: z.object({ choice: z.enum(["a", "b"]) }) };
const ep = (model: string) => ({ baseUrl: "http://x", model, apiKey: "k" });

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const toolCall = (args: string) => ({ choices: [{ message: { tool_calls: [{ function: { name: "pick", arguments: args } }] } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });

describe("模型网关", () => {
  it("从环境变量读主备配置；主模型没配返回 null", () => {
    expect(endpointsFromEnv({})).toBeNull();
    const e = endpointsFromEnv({ MODEL_BASE_URL: "http://a/v1/", MODEL_NAME: "m", MODEL_API_KEY: "k", FALLBACK_MODEL_BASE_URL: "http://b", FALLBACK_MODEL_NAME: "f", FALLBACK_MODEL_API_KEY: "k2" });
    expect(e?.primary.baseUrl).toBe("http://a/v1");
    expect(e?.fallback?.model).toBe("f");
  });

  it("强制函数调用，参数按 schema 校验", async () => {
    let sent: Record<string, unknown> = {};
    const gw = new OpenAiCompatibleGateway({
      primary: ep("m"),
      fetchImpl: async (_u, init) => {
        sent = JSON.parse(String(init?.body));
        return reply(toolCall('{"choice":"b"}'));
      },
    });
    const r = await gw.call({ purpose: "t", messages: [{ role: "user", content: "hi" }], fn });
    expect(r.args).toEqual({ choice: "b" });
    expect(r.usage).toEqual({ promptTokens: 10, completionTokens: 2 });
    expect(sent["tool_choice"]).toEqual({ type: "function", function: { name: "pick" } });
  });

  it("参数不符合 schema → BAD_OUTPUT，不切备用", async () => {
    let calls = 0;
    const gw = new OpenAiCompatibleGateway({
      primary: ep("m"),
      fallback: ep("f"),
      fetchImpl: async () => {
        calls++;
        return reply(toolCall('{"choice":"z"}'));
      },
    });
    await expect(gw.call({ purpose: "t", messages: [], fn })).rejects.toMatchObject({ kind: "BAD_OUTPUT" });
    expect(calls).toBe(1);
  });

  it("主模型 5xx → 切备用模型", async () => {
    const gw = new OpenAiCompatibleGateway({
      primary: ep("m"),
      fallback: ep("f"),
      fetchImpl: async (_u, init) => (JSON.parse(String(init?.body)).model === "m" ? reply({ error: "down" }, 503) : reply(toolCall('{"choice":"a"}'))),
    });
    const r = await gw.call({ purpose: "t", messages: [], fn });
    expect(r.fallback).toBe(true);
  });

  it("没有函数调用时从文本里解析 JSON", async () => {
    const gw = new OpenAiCompatibleGateway({ primary: ep("m"), fetchImpl: async () => reply({ choices: [{ message: { content: '好的：\n```json\n{"choice":"a"}\n```' } }] }) });
    expect((await gw.call({ purpose: "t", messages: [], fn })).args).toEqual({ choice: "a" });
    expect(() => parseJsonLoose("没有")).toThrow(ModelError);
  });

  it("预算守卫拒绝时不发请求", async () => {
    const gw = new OpenAiCompatibleGateway({ primary: ep("m"), budgetGuard: () => "今日模型预算已用完", fetchImpl: async () => reply({}) });
    await expect(gw.call({ purpose: "t", messages: [], fn })).rejects.toMatchObject({ kind: "BUDGET" });
  });
});
