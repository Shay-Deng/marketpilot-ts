import { describe, expect, it } from "vitest";
import { OpenAiEmbedder } from "../src/embed.js";

// 向量接口偶尔超时或限流：每批重试，4xx 不重试
describe("OpenAiEmbedder 重试", () => {
  const ok = (n: number) =>
    new Response(JSON.stringify({ data: Array.from({ length: n }, (_, index) => ({ index, embedding: [index, 1] })) }), { status: 200 });
  const make = (responses: (() => Response)[]) => {
    let calls = 0;
    const fetchImpl = (async () => {
      const r = responses[calls++];
      if (!r) throw new Error("多调了一次");
      return r();
    }) as typeof fetch;
    return { e: new OpenAiEmbedder({ baseUrl: "http://x", apiKey: "k", model: "m", dim: 2, fetchImpl }), calls: () => calls };
  };

  it("超时和 429 之后重试成功", async () => {
    const t = make([
      () => {
        throw new DOMException("timeout", "TimeoutError");
      },
      () => new Response("busy", { status: 429 }),
      () => ok(2),
    ]);
    expect(await t.e.embed(["a", "b"])).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(t.calls()).toBe(3);
  }, 10_000);

  it("400 不重试", async () => {
    const t = make([() => new Response("bad", { status: 400 })]);
    await expect(t.e.embed(["a"])).rejects.toThrow("400");
    expect(t.calls()).toBe(1);
  });

  it("调用方取消了不重试", async () => {
    const ac = new AbortController();
    const t = make([
      () => {
        ac.abort();
        throw new DOMException("aborted", "AbortError");
      },
    ]);
    await expect(t.e.embed(["a"], ac.signal)).rejects.toThrow();
    expect(t.calls()).toBe(1);
  });
});
