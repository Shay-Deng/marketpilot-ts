import { describe, expect, it } from "vitest";
import { CheckFailed, createDeepProbe, diskCheck, modelCheck } from "../src/deep-health.js";

// 深度健康检查：站外巡检靠它发现"页面能开但排查跑不了"
describe("深度健康检查", () => {
  const ok = (name: string, required = true) => ({ name, required, run: async () => undefined });
  const bad = (name: string, err: Error, required = true) => ({ name, required, run: async () => Promise.reject(err) });

  it("必需项都正常：整体正常", async () => {
    const r = await createDeepProbe([ok("postgres"), ok("model")])();
    expect(r.ok).toBe(true);
    expect(r.checks).toEqual({ postgres: "ok", model: "ok" });
  });

  it("必需项失败：整体不正常；内部报错原文不带出去", async () => {
    const r = await createDeepProbe([ok("postgres"), bad("base", new Error("connect ECONNREFUSED agent-adapter:8099"))])();
    expect(r.ok).toBe(false);
    expect(r.checks["base"]).toBe("不可用");
    expect(JSON.stringify(r)).not.toContain("agent-adapter");
  });

  it("可选项失败：只报告，不影响整体", async () => {
    const r = await createDeepProbe([ok("model"), bad("model_fallback", new CheckFailed("密钥无效"), false)])();
    expect(r.ok).toBe(true);
    expect(r.checks["model_fallback"]).toBe("密钥无效");
  });

  it("检查卡住：按超时算失败", async () => {
    const hang = { name: "base", required: true, run: () => new Promise<void>(() => undefined) };
    const r = await createDeepProbe([hang], { timeoutMs: 20 })();
    expect(r).toMatchObject({ ok: false, checks: { base: "超时" } });
  });

  it("缓存期内重复访问不重复检查，过期后重新检查", async () => {
    let calls = 0;
    let t = 0;
    const probe = createDeepProbe([{ name: "model", required: true, run: async () => void calls++ }], { ttlMs: 1000, now: () => t });
    await Promise.all([probe(), probe()]);
    await probe();
    expect(calls).toBe(1);
    t = 1000;
    await probe();
    expect(calls).toBe(2);
  });

  it("模型密钥：401 报密钥无效，其他错误报状态码，请求里带上密钥", async () => {
    const seen: string[] = [];
    const fake = (status: number) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push(`${String(url)} ${new Headers(init?.headers).get("authorization")}`);
        return new Response("{}", { status });
      }) as typeof fetch;
    const ep = { baseUrl: "https://model.example/v1", apiKey: "sk-test" };
    const probeOf = (status: number) => createDeepProbe([modelCheck("model", true, ep, fake(status))])();
    expect((await probeOf(200)).ok).toBe(true);
    expect((await probeOf(401)).checks["model"]).toBe("密钥无效");
    expect((await probeOf(500)).checks["model"]).toBe("HTTP 500");
    expect(seen[0]).toBe("https://model.example/v1/models Bearer sk-test");
  });

  it("磁盘余量低于阈值：报剩余多少", async () => {
    const GB = 1024 ** 3;
    const fs = (freeGb: number) => async () => ({ bavail: freeGb * 256, bsize: GB / 256 });
    expect((await createDeepProbe([diskCheck(3 * GB, fs(20))])()).ok).toBe(true);
    const low = await createDeepProbe([diskCheck(3 * GB, fs(1.5))])();
    expect(low).toMatchObject({ ok: false, checks: { disk: "磁盘剩余 1.5G" } });
  });
});
