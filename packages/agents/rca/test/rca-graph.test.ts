import { MemorySaver } from "@langchain/langgraph";
import type { MarketingReadPort, RunEventDraft } from "@marketpilot/contracts";
import {
  createReadPortTools,
  InMemoryEvidenceStore,
  InMemoryInvocationLog,
  InMemoryResultStore,
  type ModelGateway,
  type ModelRequest,
  type ModelResponse,
  ToolRegistry,
} from "@marketpilot/harness";
import { describe, expect, it } from "vitest";
import { compileRcaGraph, type RcaDeps } from "../src/graph.js";
import { MockModel, type MockModelOptions } from "../src/mock-model.js";
import { runRca } from "../src/run.js";
import type { DecideView } from "../src/views.js";
import { DATA_AS_OF, F1, F1_OPS, F1_STATS, F3, ontology, stubPort, TICKET } from "./fixtures.js";

function setup(port: MarketingReadPort, model: ModelGateway, extra: Partial<RcaDeps> = {}) {
  const registry = new ToolRegistry();
  for (const t of createReadPortTools(port)) registry.register(t);
  const evidence = new InMemoryEvidenceStore();
  const events: RunEventDraft[] = [];
  const deps: RcaDeps = {
    registry,
    ontology,
    model,
    evidence,
    results: new InMemoryResultStore(),
    invocations: new InMemoryInvocationLog(),
    emit: (e) => {
      events.push(e);
    },
    now: () => new Date(DATA_AS_OF),
    ...extra,
  };
  return { deps, evidence, events };
}

const input = { ticketText: TICKET, reportedAt: DATA_AS_OF };

async function run(port: MarketingReadPort, mock: MockModelOptions = {}) {
  const model = new MockModel(mock);
  const { deps, evidence, events } = setup(port, model);
  const graph = compileRcaGraph(deps);
  const state = await runRca(graph, { runId: "run_test_1", input });
  return { state, evidence, events, model };
}

describe("RCA 图 · Mock 模型", () => {
  it("F1：ROOT_CAUSE_FOUND · S7，置信度由代码按证据等级算出", async () => {
    const { state, evidence, events } = await run(stubPort(F1(), { stats: F1_STATS, ops: F1_OPS }));
    const r = state.finalReport!;
    expect(r.verdict).toBe("ROOT_CAUSE_FOUND");
    expect(r.rootCause?.stage).toBe("S7");
    expect(r.rootCause?.code).toBe("AWARD_TASK_STUCK");
    // 引用了 L4 变更证据 → high
    expect(r.confidence).toBe("high");
    const all = await evidence.list("run_test_1");
    const kinds = r.evidence.map((c) => (all.find((e) => e.evidenceId === c.evidenceId)?.payload as { kind: string }).kind);
    expect(kinds).toEqual(expect.arrayContaining(["BREAK", "STAGE_STATS", "CHANGE"]));
    // 只关联断点之前的消费者下线事件，10:20 的前端发布不算
    expect(r.evidence.some((c) => c.summary.includes("op1"))).toBe(true);
    expect(r.evidence.some((c) => c.summary.includes("op2"))).toBe(false);
    // 处置动作来自代码规则表，高风险动作必须审批
    // 补发动作由代码绑定断点那笔订单，幂等键用业务键（订单号 + 奖品号）
    const reissue = r.actions.find((a) => a.type === "REISSUE_AWARD");
    expect(reissue?.needsApproval).toBe(true);
    expect(reissue?.payload?.["orderId"]).toBeTruthy();
    expect(reissue?.idempotencyKey).toBe(`reissue:${reissue?.payload?.["orderId"]}:${reissue?.payload?.["awardId"]}`);
    expect(state.steps).toBeLessThanOrEqual(12);
    expect(events[0]?.type).toBe("step.started");
    expect(events.some((e) => e.type === "tool.result")).toBe(true);
  });

  it("F1 没有统计和运维事件时只有 L2 断点证据 → INCONCLUSIVE", async () => {
    const { state } = await run(stubPort(F1(), {}));
    expect(state.finalReport!.verdict).toBe("INCONCLUSIVE");
    expect(state.finalReport!.unknowns.join("")).toMatch(/L3|新证据/);
  });

  it("F3：命中预期结果 → NO_ISSUE，附本体里的客服话术", async () => {
    const { state } = await run(stubPort(F3()));
    const r = state.finalReport!;
    expect(r.verdict).toBe("NO_ISSUE");
    expect(r.explanation).toBeTruthy();
    // 结果码给 gateway 选回给用户的答复模板（explanation 是客服口径，不直接发给用户）
    expect(r.expectedCode).toBe("QUOTA_LOCK_FALLBACK");
    expect(r.confidence).toBe("medium");
  });

  it("引用了不存在的证据：给一次重写机会，仍不过 → 不允许输出 ROOT_CAUSE_FOUND", async () => {
    const { state, model } = await run(stubPort(F1(), { stats: F1_STATS, ops: F1_OPS }), { fabricateEvidence: true });
    expect(state.finalReport!.verdict).toBe("INCONCLUSIVE");
    expect(state.finalReport!.evidence.some((e) => e.evidenceId === "ev_fabricated0001")).toBe(false);
    expect(model.calls.filter((c) => c === "report")).toHaveLength(2);
  });

  it("把预期结果误判为故障：被校验拦下，不会出 ROOT_CAUSE_FOUND", async () => {
    const { state } = await run(stubPort(F3()), { falsePositive: true });
    expect(state.finalReport!.verdict).toBe("INCONCLUSIVE");
  });

  it("重复取同一个证据：循环检测终止，输出 INCONCLUSIVE", async () => {
    const { state } = await run(stubPort(F1(), { ops: F1_OPS }), { repeatCollect: true });
    expect(state.finalReport!.verdict).toBe("INCONCLUSIVE");
    expect(state.rounds).toBeLessThanOrEqual(8);
  });

  it("模型选了已经调用过的工具：提醒一次让它重选，不会因为连续没有新证据而提前收场", async () => {
    // 能力弱一些的真实模型会反复选同一个工具：第一次取完统计后还想再取，只有被提醒后才换
    class StubbornModel implements ModelGateway {
      readonly inner = new MockModel();
      reminded = 0;
      prompts: string[] = [];
      async call<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        if (req.purpose === "decide") {
          const text = req.messages.map((m) => m.content).join("\n");
          this.prompts.push(text);
          const reminded = text.includes("已经调用过，再调一次结果也一样");
          if (reminded) this.reminded++;
          if ((req.state as DecideView).collectedTools.includes("getStageStats") && !reminded) {
            const args = req.fn.schema.parse({ hypothesis: "再看一次统计", action: "collect", tool: "getStageStats", args: { stage: "S7" }, reason: "再确认" });
            return { args, model: "stub", usage: { promptTokens: 0, completionTokens: 0 }, fallback: false };
          }
        }
        return this.inner.call(req);
      }
    }
    const model = new StubbornModel();
    const { deps } = setup(stubPort(F1(), { stats: F1_STATS, ops: F1_OPS }), model);
    const state = await runRca(compileRcaGraph(deps), { runId: "run_test_1", input });
    expect(model.reminded).toBeGreaterThan(0);
    expect(state.finalReport!.verdict).toBe("ROOT_CAUSE_FOUND");
    expect(state.finalReport!.confidence).toBe("high");
    // 提示里由代码列出还差哪些关联取证，以及已经调用过的工具
    expect(model.prompts[0]).toContain("还没调用、能产出 L3/L4 证据的工具：getStageStats、getOpsEvents");
    expect(model.prompts.at(-1)).toContain("已经调用过的工具（不要重复调用）：");
  });

  it("模型不可用：抽取失败且没带 id → INCONCLUSIVE，不抛出图外", async () => {
    const { state } = await run(stubPort(F1()), { fail: true });
    expect(state.finalReport!.verdict).toBe("INCONCLUSIVE");
    expect(state.finalReport!.unknowns.join("")).toContain("抽取失败");
  });

  it("工单里没有用户 id → INCONCLUSIVE", async () => {
    const { deps } = setup(stubPort(F1()), new MockModel());
    const state = await runRca(compileRcaGraph(deps), { runId: "run_test_2", input: { ticketText: "我的奖品没到账", reportedAt: DATA_AS_OF } });
    expect(state.finalReport!.verdict).toBe("INCONCLUSIVE");
  });

  it("用户指明了哪一次抽奖：时间窗只覆盖这次抽奖前后几分钟，不查整整 24 小时", async () => {
    const windows: unknown[] = [];
    const port = stubPort(F1(), { stats: F1_STATS, ops: F1_OPS });
    const spy: MarketingReadPort = {
      ...port,
      getAwardTask: (q) => {
        windows.push(q.window);
        return port.getAwardTask(q);
      },
    };
    const { deps } = setup(spy, new MockModel());
    const drawAt = "2026-11-20T09:30:00.000Z";
    await runRca(compileRcaGraph(deps), { runId: "run_test_draw", input: { ...input, drawAt } });
    expect(windows[0]).toEqual({ from: "2026-11-20T09:28:00.000Z", to: "2026-11-20T09:32:00.000Z" });
  });

  it("模型给的参数里换了用户 id：被强制改回本次排查对象", async () => {
    const calls: unknown[] = [];
    const port = stubPort(F1(), { stats: F1_STATS, ops: F1_OPS });
    const spy: MarketingReadPort = {
      ...port,
      getStageStats: (q) => {
        calls.push(q);
        return port.getStageStats(q);
      },
      getRiskListMembership: (q) => {
        calls.push(q);
        return port.getRiskListMembership(q);
      },
    };
    const model: ModelGateway = {
      async call(req) {
        if (req.purpose === "decide" && calls.length === 0) {
          return { args: req.fn.schema.parse({ hypothesis: "h", action: "collect", tool: "getRiskListMembership", args: { userId: "someone_else" }, reason: "r" }), model: "x", usage: { promptTokens: 0, completionTokens: 0 }, fallback: false };
        }
        return new MockModel().call(req);
      },
    };
    const { deps } = setup(spy, model);
    await runRca(compileRcaGraph(deps), { runId: "run_test_3", input });
    expect(calls[0]).toMatchObject({ userId: "u_target", activityId: "a1" });
  });
});

describe("RCA 图 · checkpoint 断点恢复", () => {
  it("中途被打断后从 checkpoint 继续：已完成的节点不重跑，读工具不重复打底座", async () => {
    const counter = new Map<string, number>();
    const port = stubPort(F1(), { stats: F1_STATS, ops: F1_OPS, counter });
    const controller = new AbortController();
    const inner = new MockModel();
    let reportCalls = 0;
    const model: ModelGateway = {
      async call(req) {
        if (req.purpose === "report" && reportCalls++ === 0) {
          // 模拟 worker 在出报告时被杀
          controller.abort();
          await new Promise((r) => setTimeout(r, 5));
          throw new Error("killed");
        }
        return inner.call(req);
      },
    };
    const saver = new MemorySaver();
    const { deps } = setup(port, model);
    const graph = compileRcaGraph(deps, { checkpointer: saver });
    await expect(runRca(graph, { runId: "run_resume", input, signal: controller.signal })).rejects.toThrow();

    // 新 worker：同一个 checkpointer，重新构图
    const graph2 = compileRcaGraph(deps, { checkpointer: saver });
    const state = await runRca(graph2, { runId: "run_resume", input });
    expect(state.finalReport!.verdict).toBe("ROOT_CAUSE_FOUND");
    for (const [m, n] of counter) expect([m, n]).toEqual([m, 1]);
    // 再调一次：已经跑完，直接返回最终状态
    const again = await runRca(graph2, { runId: "run_resume", input });
    expect(again.finalReport).toEqual(state.finalReport);
  });
});
