import { PortError, type MarketingReadPort } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyTool,
  BreakerRegistry,
  BudgetTracker,
  CircuitBreaker,
  createReadPortTools,
  InMemoryEvidenceStore,
  InMemoryInvocationLog,
  InMemoryResultStore,
  type InvocationContext,
  invokeTool,
  LoopDetector,
  type ToolCallRecord,
  ToolRegistry,
} from "../src/index.js";

// 一个可控的假工具：按 mode 决定行为
function fakeTool(over: Partial<AnyTool> = {}): AnyTool {
  return {
    name: "probe",
    version: 1,
    description: "测试用工具",
    input: z.object({ userId: z.string().min(1), mode: z.enum(["ok", "transient", "notfound", "slow", "big", "phone"]).default("ok") }),
    risk: "read",
    timeoutMs: 50,
    idempotent: true,
    concurrencySafe: true,
    async execute(args: { userId: string; mode: string }) {
      if (args.mode === "transient") throw new Error("连接被重置");
      if (args.mode === "notfound") throw new PortError("NOT_FOUND", `用户 ${args.userId} 没有记录`);
      if (args.mode === "slow") await new Promise((r) => setTimeout(r, 200));
      if (args.mode === "big") return { rows: Array.from({ length: 500 }, (_, i) => ({ i })) };
      if (args.mode === "phone") return { phone: "13812345678" };
      return { userId: args.userId, count: 3 };
    },
    toEvidence: (_a: unknown, r: unknown) => [{ level: 1, stage: "S7", summary: "probe 结果", payload: r }],
    summarize: () => "probe 返回",
    ...over,
  };
}

function setup(tools: AnyTool[] = [fakeTool()], over: Partial<InvocationContext> = {}) {
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  const records: ToolCallRecord[] = [];
  const ctx: InvocationContext = {
    runId: "r1",
    stepId: "collect:1:0",
    permission: { actor: { userId: "cs1", roles: ["support"] }, agentTools: tools.map((t) => t.name) },
    budget: new BudgetTracker(100),
    loop: new LoopDetector(8, 3),
    breakers: new BreakerRegistry(() => new CircuitBreaker(2, 60_000)),
    evidence: new InMemoryEvidenceStore(),
    results: new InMemoryResultStore(),
    invocations: new InMemoryInvocationLog(),
    record: (r) => void records.push(r),
    retry: { retries: 2, baseDelayMs: 1, sleep: async () => {} },
    ...over,
  };
  return { registry, ctx, records };
}

let step = 0;
// 每次调用换一个 stepId，避免命中步骤去重
const next = (ctx: InvocationContext) => ({ ...ctx, stepId: `collect:1:${step++}` });

describe("8 步生命周期：成功路径", () => {
  it("执行成功，结果进证据库，给模型的数据标记为不可信，并写记录", async () => {
    const { registry, ctx, records } = setup();
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result.ok).toBe(true);
    if (!out.result.ok) return;
    expect(out.result.evidenceIds).toHaveLength(1);
    expect(out.result.data).toMatchObject({ untrusted: true, content: { userId: "u1", count: 3 } });
    expect(await ctx.evidence.get("r1", out.result.evidenceIds[0]!)).toMatchObject({ level: 1, stage: "S7", source: "probe@v1" });
    expect(records).toEqual([expect.objectContaining({ tool: "probe@v1", ok: true, cached: false })]);
    expect(ctx.budget.spent).toBe(1);
  });

  it("大结果卸载：模型只拿到开头和 resultRef", async () => {
    const { registry, ctx } = setup([fakeTool()], { maxResultChars: 200 });
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1", mode: "big" } }, ctx);
    expect(out.result.ok && out.result.truncated).toBe(true);
    expect(out.result.ok && out.result.resultRef).toMatch(/^res_/);
  });

  it("结果脱敏", async () => {
    const { registry, ctx } = setup();
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1", mode: "phone" } }, ctx);
    expect(JSON.stringify(out.result)).toContain("138****5678");
    expect(JSON.stringify(out.result)).not.toContain("13812345678");
  });
});

describe("5 种设计错误码各一个用例（错误作为结果返回，不抛出）", () => {
  it("TRANSIENT：重试耗尽后才交给模型", async () => {
    let calls = 0;
    const t = fakeTool({
      async execute() {
        calls++;
        throw new Error("连接被重置");
      },
    });
    const { registry, ctx } = setup([t]);
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
    // 首次 + 2 次重试
    expect(calls).toBe(3);
  });

  it("INVALID_ARGS：告诉模型哪个字段、为什么", async () => {
    const { registry, ctx } = setup();
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "INVALID_ARGS", issues: [{ path: "userId" }] } });
    expect(ctx.budget.spent).toBe(0);
  });

  it("PERMISSION_DENIED：工具不在 Agent 工具集里", async () => {
    const { registry, ctx } = setup([fakeTool()], {
      permission: { actor: { userId: "cs1", roles: ["support"] }, agentTools: [] },
    });
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "PERMISSION_DENIED" } });
  });

  it("PERMISSION_DENIED：角色不够（客服用不了写工具）", async () => {
    const { registry, ctx } = setup([fakeTool({ risk: "low_write" })]);
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "PERMISSION_DENIED" } });
  });

  it("CIRCUIT_OPEN：连续失败后熔断，不再打数据源", async () => {
    let calls = 0;
    const t = fakeTool({
      idempotent: false,
      async execute() {
        calls++;
        throw new Error("down");
      },
    });
    const { registry, ctx } = setup([t]);
    await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, next(ctx));
    await invokeTool(registry, { tool: "probe", args: { userId: "u2" } }, next(ctx));
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u3" } }, next(ctx));
    expect(out.result).toMatchObject({ ok: false, error: { code: "CIRCUIT_OPEN" } });
    expect(calls).toBe(2);
  });

  it("NOT_FOUND：区分查无此数据和查询失败，不重试、不计入熔断", async () => {
    const { registry, ctx } = setup();
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1", mode: "notfound" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(ctx.breakers.for("probe@v1").current).toBe("CLOSED");
  });
});

describe("生命周期里的其他拦截", () => {
  it("顺序检查：前置条件不满足就不执行", async () => {
    const t = fakeTool({ precondition: () => "必须先有本次的 dry-run 结果" });
    const { registry, ctx } = setup([t]);
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "PRECONDITION_FAILED" } });
  });

  it("预算不够：这次不执行，标记终止", async () => {
    const { registry, ctx } = setup([fakeTool()], { budget: new BudgetTracker(1) });
    await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, next(ctx));
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u2" } }, next(ctx));
    expect(out.result).toMatchObject({ ok: false, error: { code: "BUDGET_EXCEEDED", terminal: true } });
  });

  it("循环检测：第一次提示换策略，第二次终止", async () => {
    const { registry, ctx } = setup([fakeTool()], { loop: new LoopDetector(8, 2) });
    const call = { tool: "probe", args: { userId: "u1" } };
    await invokeTool(registry, call, next(ctx));
    const warn = await invokeTool(registry, call, next(ctx));
    expect(warn.result).toMatchObject({ ok: false, error: { code: "LOOP_DETECTED" } });
    expect(!warn.result.ok && warn.result.error.terminal).toBeFalsy();
    await invokeTool(registry, { tool: "probe", args: { userId: "u2" } }, next(ctx));
    const stop = await invokeTool(registry, { tool: "probe", args: { userId: "u2" } }, next(ctx));
    expect(stop.result).toMatchObject({ ok: false, error: { code: "LOOP_DETECTED", terminal: true } });
  });

  it("高风险写：没有审批就不执行", async () => {
    let executed = false;
    const t = fakeTool({
      risk: "high_write",
      async execute() {
        executed = true;
        return {};
      },
    });
    const { registry, ctx } = setup([t], { permission: { actor: { userId: "a", roles: ["admin"] }, agentTools: ["probe"] } });
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "APPROVAL_REQUIRED" } });
    expect(executed).toBe(false);
  });

  it("审批通过后执行", async () => {
    const t = fakeTool({ risk: "high_write" });
    const { registry, ctx } = setup([t], {
      permission: { actor: { userId: "a", roles: ["admin"] }, agentTools: ["probe"] },
      approval: async () => "APPROVED",
    });
    expect((await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx)).result.ok).toBe(true);
  });

  it("审批驳回", async () => {
    const t = fakeTool({ risk: "high_write" });
    const { registry, ctx } = setup([t], {
      permission: { actor: { userId: "a", roles: ["admin"] }, agentTools: ["probe"] },
      approval: async () => "REJECTED",
    });
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(!out.result.ok && out.result.error.message).toContain("驳回");
  });

  it("超时按瞬时错误处理", async () => {
    const { registry, ctx } = setup([fakeTool({ idempotent: false })]);
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1", mode: "slow" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "TRANSIENT", message: expect.stringContaining("超时") } });
  });

  it("expect 不满足：标 EXPECT_UNMET", async () => {
    const t = fakeTool({ expect: (a: { userId: string }, r: { userId: string }) => (r.userId === a.userId ? "故意不满足" : null) });
    const { registry, ctx } = setup([t]);
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "EXPECT_UNMET" } });
  });

  it("出参 schema 不对：当作瞬时错误", async () => {
    const t = fakeTool({ output: z.object({ total: z.number() }) });
    const { registry, ctx } = setup([t]);
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
  });

  it("取消：已取消的 run 不再执行", async () => {
    const ac = new AbortController();
    ac.abort();
    const { registry, ctx } = setup([fakeTool()], { signal: ac.signal });
    const out = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "CANCELLED" } });
  });

  it("未知工具", async () => {
    const { registry, ctx } = setup();
    const out = await invokeTool(registry, { tool: "nope", args: {} }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "INVALID_ARGS" } });
  });

  it("记录回调出错不影响结果", async () => {
    const { registry, ctx } = setup([fakeTool()], {
      record: () => {
        throw new Error("trace 挂了");
      },
    });
    expect((await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx)).result.ok).toBe(true);
  });
});

describe("步骤去重（plan.md §3 #4）", () => {
  it("同一 stepId、同一调用重放时直接取第一次的结果，不重复执行", async () => {
    let calls = 0;
    const t = fakeTool({
      async execute() {
        calls++;
        return { n: calls };
      },
    });
    const { registry, ctx } = setup([t], { loop: new LoopDetector(8, 99) });
    const a = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    const b = await invokeTool(registry, { tool: "probe", args: { userId: "u1" } }, ctx);
    expect(calls).toBe(1);
    expect(b.cached).toBe(true);
    expect(b.result).toEqual(a.result);
  });
});

describe("读端口工具", () => {
  const T = (s: string) => `2026-11-20T${s}.000Z`;
  const port = {
    async getAwardTask() {
      return {
        dataAsOf: T("10:40:00"),
        tasks: [{ taskId: "t1", orderId: "o1", awardId: "102", createdAt: T("10:00:05"), updatedAt: T("10:00:05"), state: "CREATE", retryCount: 0 }],
      };
    },
  } as unknown as MarketingReadPort;

  it("15 个方法都包成 name@v1 只读工具", () => {
    const tools = createReadPortTools(port);
    expect(tools).toHaveLength(15);
    expect(tools.every((t) => t.risk === "read" && t.version === 1 && t.idempotent)).toBe(true);
  });

  it("调用成功：L1 证据带阶段，摘要带条数", async () => {
    const tools = createReadPortTools(port);
    const { registry, ctx } = setup(tools);
    const args = { userId: "u1", activityId: "a1", window: { from: T("00:00:00"), to: T("23:59:59") } };
    const out = await invokeTool(registry, { tool: "getAwardTask", args }, ctx);
    expect(out.summary).toContain("tasks 1 条");
    const ev = await ctx.evidence.list("r1");
    expect(ev[0]).toMatchObject({ level: 1, stage: "S7", source: "getAwardTask@v1" });
  });

  it("expect：返回的记录不在查询窗口内 → EXPECT_UNMET", async () => {
    const tools = createReadPortTools(port);
    const { registry, ctx } = setup(tools);
    const args = { userId: "u1", activityId: "a1", window: { from: T("11:00:00"), to: T("12:00:00") } };
    const out = await invokeTool(registry, { tool: "getAwardTask", args }, ctx);
    expect(out.result).toMatchObject({ ok: false, error: { code: "EXPECT_UNMET" } });
  });
});

describe("工具注册表与权限过滤", () => {
  it("重复注册报错；只给 name 时取最高版本；清单带版本", async () => {
    const { filterToolsFor } = await import("../src/index.js");
    const r = new ToolRegistry();
    r.register(fakeTool()).register(fakeTool({ version: 2 }));
    expect(() => r.register(fakeTool())).toThrow();
    expect(r.get("probe")?.version).toBe(2);
    expect(r.get("probe@v1")?.version).toBe(1);
    expect(r.manifest()).toEqual(["probe@v1", "probe@v2"]);
    const visible = filterToolsFor(
      [fakeTool(), fakeTool({ name: "write", risk: "high_write" }), fakeTool({ name: "other" })],
      { actor: { userId: "cs", roles: ["support"] }, agentTools: ["probe", "write"] },
    );
    expect(visible.map((t) => t.name)).toEqual(["probe"]);
  });
});
