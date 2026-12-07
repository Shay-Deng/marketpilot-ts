import { MemorySaver } from "@langchain/langgraph";
import type {
  ActivityConfigView,
  AwardCatalogEntry,
  CommandEnvelope,
  CommandResult,
  CopilotConfigPort,
  MarketingCommandPort,
  PreparedCommand,
  RunEventDraft,
  SimulationReport,
  StrategyDraft,
} from "@marketpilot/contracts";
import { InMemoryEvidenceStore, InMemoryResultStore } from "@marketpilot/harness";
import { buildArmoryTable } from "@marketpilot/operators";
import { describe, expect, it } from "vitest";
import { compileCopilotGraph, CopilotMockModel, type CopilotMockOptions, runCopilot } from "../src/index.js";

const CATALOG: AwardCatalogEntry[] = [
  { awardId: 101, awardKey: "user_credit_random", config: "1,100", desc: "随机积分", deliverable: true, randomCredit: true },
  { awardId: 102, awardKey: "openai_use_count", config: "5", desc: "5次使用", deliverable: true, randomCredit: false },
  { awardId: 103, awardKey: "openai_use_count", config: "10", desc: "10次使用", deliverable: true, randomCredit: false },
  { awardId: 104, awardKey: "openai_use_count", config: "20", desc: "20次使用", deliverable: true, randomCredit: false },
  { awardId: 105, awardKey: "openai_model", config: "gpt-4", desc: "模型", deliverable: false, randomCredit: false },
];

// 端口桩：Agent 包不能依赖 adapter，这里只模拟接口行为（完整的内存底座在 eval 里测）
class StubPort implements CopilotConfigPort, MarketingCommandPort {
  readonly commands: CommandEnvelope<Record<string, string>>[] = [];
  views = new Map<number, ActivityConfigView>();
  rejectDryRun = false;
  wrongAssembly = false;
  async catalog() {
    return CATALOG;
  }
  async simulate(draft: StrategyDraft, b: { budgetFen: number }): Promise<SimulationReport> {
    return {
      simulatedDraws: 100_000,
      totalDraws: 1000,
      replicates: 10,
      seed: 1,
      awards: draft.awards.map((a) => ({ awardId: a.awardId, configuredRate: a.rate, tableRate: a.rate, finalRate: a.rate, expectedIssued: 1, stockOutProbability: 0 })),
      nonFallbackWinRate: 0.09,
      costFen: { expected: 100, p50: 100, p95: 120, max: 130, worstCase: 200 },
      budgetFen: b.budgetFen,
    };
  }
  async activity(id: number) {
    return this.views.get(id) ?? null;
  }
  async prepareSubmit(draft: StrategyDraft): Promise<PreparedCommand> {
    const t = buildArmoryTable(draft.awards);
    return {
      type: "SUBMIT_STRATEGY_CONFIG",
      payload: { rows: JSON.stringify(draft.awards), extras: "{}", expectedConfigHash: "NEW" },
      summary: "新建活动",
      activityId: 900001,
      expectedAssembly: { total: t.total, cells: Object.fromEntries([...t.cells].map(([k, v]) => [String(k), v])) },
      diff: ["新建活动 900001"],
    };
  }
  async prepareAddStock(view: ActivityConfigView, awardId: number, add: number): Promise<PreparedCommand> {
    return { type: "ADD_STOCK", payload: { activityId: String(view.activityId), awardId: String(awardId), add: String(add), expectedConfigHash: view.configHash }, summary: "补库存", activityId: view.activityId, diff: [] };
  }
  async prepareExtendEnd(view: ActivityConfigView): Promise<PreparedCommand> {
    return { type: "EXTEND_END", payload: { activityId: String(view.activityId), newEndAt: "2026-12-01 00:00:00", expectedConfigHash: view.configHash }, summary: "延期", activityId: view.activityId, diff: [] };
  }
  async assembly() {
    return null;
  }
  async execute<P>(c: CommandEnvelope<P>): Promise<CommandResult> {
    const cmd = c as unknown as CommandEnvelope<Record<string, string>>;
    this.commands.push(cmd);
    if (cmd.dryRun) return this.rejectDryRun ? { status: "REJECTED", idempotencyKey: cmd.idempotencyKey, message: "编号被占用" } : { status: "ACCEPTED", idempotencyKey: cmd.idempotencyKey, message: "试执行通过" };
    if (!cmd.approvalTicket) return { status: "REJECTED", idempotencyKey: cmd.idempotencyKey, message: "没有票据" };
    let cells: Record<string, number> = {};
    if (cmd.type === "SUBMIT_STRATEGY_CONFIG") {
      const awards = JSON.parse(cmd.payload["rows"]!) as StrategyDraft["awards"];
      cells = Object.fromEntries([...buildArmoryTable(awards).cells].map(([k, v]) => [String(k), v]));
      if (this.wrongAssembly) cells["101"] = (cells["101"] ?? 0) - 1;
    }
    const total = Object.values(cells).reduce((a, b) => a + b, 0) + (this.wrongAssembly ? 1 : 0);
    return { status: "DONE", idempotencyKey: cmd.idempotencyKey, message: "已生效", detail: { assembly: { total, cells } } };
  }
}

function setup(mock: CopilotMockOptions = {}) {
  const port = new StubPort();
  const events: RunEventDraft[] = [];
  const model = new CopilotMockModel(mock);
  const graph = compileCopilotGraph(
    { model, config: port, commands: port, evidence: new InMemoryEvidenceStore(), results: new InMemoryResultStore(), emit: (e) => void events.push(e), now: () => new Date("2026-11-01T00:00:00Z") },
    { checkpointer: new MemorySaver() },
  );
  return { port, events, model, graph };
}

const FULL = "做一个「双11积分抽奖」，预算 5 万元，2026-11-11 到 2026-11-12，预计 1 万人，每人最多 10 次";
const approve = { kind: "DECISION" as const, decision: "APPROVE" as const, approver: "ops-1", ticket: "tk-1" };

describe("Copilot 图", () => {
  it("需求齐全：生成 → 校验 → 模拟 → 试执行 → 等审批；批准后提交并回读一致", async () => {
    const { port, graph, events } = setup();
    const first = await runCopilot(graph, { runId: "r1", input: { request: FULL } });
    expect(first.interrupt?.kind).toBe("APPROVAL");
    const card = first.interrupt!.kind === "APPROVAL" ? first.interrupt!.card : null;
    expect(card?.dryRun.status).toBe("ACCEPTED");
    expect(card?.idempotencyKey).toBe("copilot:r1:0");
    expect(first.state.validation?.ok).toBe(true);
    // 试执行不带票据
    expect(port.commands).toHaveLength(1);
    expect(port.commands[0]!.dryRun).toBe(true);

    // 没有回复时再跑一次：还是停在审批
    expect((await runCopilot(graph, { runId: "r1", input: { request: FULL } })).interrupt?.kind).toBe("APPROVAL");

    const done = await runCopilot(graph, { runId: "r1", input: { request: FULL }, resume: approve });
    expect(done.interrupt).toBeNull();
    expect(done.state.result?.outcome).toBe("APPLIED");
    expect(done.state.result?.readback?.consistent).toBe(true);
    const submit = port.commands[1]!;
    expect(submit.dryRun).toBe(false);
    expect(submit.approvalTicket).toBe("tk-1");
    expect(submit.actor.userId).toBe("ops-1");
    // 提交的 payload 和审批卡上的一致（票据绑定的就是它）
    expect(submit.payload).toEqual(card!.payload);
    expect(events.some((e) => e.type === "tool.called")).toBe(true);
  });

  it("缺预算和人数：反问；回答后继续", async () => {
    const { graph } = setup();
    const r1 = await runCopilot(graph, { runId: "r2", input: { request: "做一个「周末抽奖」，2026-11-11 到 2026-11-12，每人最多 5 次" } });
    expect(r1.interrupt?.kind).toBe("QUESTION");
    if (r1.interrupt?.kind === "QUESTION") {
      expect(r1.interrupt.missing).toEqual(["budgetFen", "expectedParticipants"]);
      expect(r1.interrupt.questions[0]).toContain("预算");
    }
    const r2 = await runCopilot(graph, { runId: "r2", input: { request: "x" }, resume: { kind: "ANSWER", text: "预算 2 万，预计 5000 人" } });
    expect(r2.interrupt?.kind).toBe("APPROVAL");
    expect(r2.state.spec?.budgetFen).toBe(2_000_000);
  });

  it("反问两轮还缺字段：不猜，交给人", async () => {
    const { graph } = setup();
    await runCopilot(graph, { runId: "r3", input: { request: "搞个抽奖活动" } });
    await runCopilot(graph, { runId: "r3", input: { request: "x" }, resume: { kind: "ANSWER", text: "预算 1 万" } });
    const r = await runCopilot(graph, { runId: "r3", input: { request: "x" }, resume: { kind: "ANSWER", text: "还没定" } });
    expect(r.interrupt).toBeNull();
    expect(r.state.result?.outcome).toBe("NEEDS_HUMAN");
    expect(r.state.result?.message).toContain("不猜");
  });

  it("第一版校验没过：按报错改一轮后通过", async () => {
    const { graph, model } = setup({ badFirstDraft: true });
    const r = await runCopilot(graph, { runId: "r4", input: { request: FULL } });
    expect(r.interrupt?.kind).toBe("APPROVAL");
    expect(r.state.rounds).toBe(2);
    expect(model.calls.filter((c) => c === "copilot_generate")).toHaveLength(2);
  });

  it("模型把兜底概率算错（其他之和不足 1）：代码补齐后一轮通过", async () => {
    const port = new StubPort();
    const inner = new CopilotMockModel();
    // 包一层：把模型给的兜底概率改成 0.5，模拟真实模型算错加法
    const model = {
      call: async (req: Parameters<CopilotMockModel["call"]>[0]) => {
        const r = await inner.call(req);
        if (req.purpose === "copilot_generate") {
          const d = r.args as unknown as StrategyDraft;
          d.awards = d.awards.map((a) => (a.awardId === 101 ? { ...a, rate: 0.5 } : a));
        }
        return r;
      },
    } as unknown as CopilotMockModel;
    const events: RunEventDraft[] = [];
    const graph = compileCopilotGraph({ model, config: port, commands: port, evidence: new InMemoryEvidenceStore(), results: new InMemoryResultStore(), emit: (e) => void events.push(e) }, { checkpointer: new MemorySaver() });
    const r = await runCopilot(graph, { runId: "rf", input: { request: FULL } });
    expect(r.interrupt?.kind).toBe("APPROVAL");
    expect(r.state.rounds).toBe(1);
    expect(r.state.draft?.awards.find((a) => a.awardId === 101)?.rate).toBeCloseTo(0.91, 6);
    expect(events.some((e) => e.type === "message.delta" && String((e.payload as { text: string }).text).includes("补齐"))).toBe(true);
  });

  it("同一条报错连续两轮：收敛保护停下，交给人", async () => {
    const { graph, port } = setup({ stubborn: true });
    const r = await runCopilot(graph, { runId: "r5", input: { request: FULL } });
    expect(r.interrupt).toBeNull();
    expect(r.state.result?.outcome).toBe("NEEDS_HUMAN");
    expect(r.state.result?.message).toContain("RATE_SUM");
    expect(r.state.rounds).toBe(2);
    expect(port.commands).toHaveLength(0);
  });

  it("驳回：不提交", async () => {
    const { graph, port } = setup();
    await runCopilot(graph, { runId: "r6", input: { request: FULL } });
    const r = await runCopilot(graph, { runId: "r6", input: { request: FULL }, resume: { kind: "DECISION", decision: "REJECT", approver: "ops-1", feedback: "预算太高" } });
    expect(r.state.result?.outcome).toBe("REJECTED");
    expect(port.commands.filter((c) => !c.dryRun)).toHaveLength(0);
  });

  it("改参数：带着意见重新生成，再等审批（幂等键换一个）", async () => {
    const { graph } = setup();
    await runCopilot(graph, { runId: "r7", input: { request: FULL } });
    const r = await runCopilot(graph, { runId: "r7", input: { request: FULL }, resume: { kind: "DECISION", decision: "REVISE", approver: "ops-1", feedback: "大奖少一点" } });
    expect(r.interrupt?.kind).toBe("APPROVAL");
    if (r.interrupt?.kind === "APPROVAL") expect(r.interrupt.card.idempotencyKey).toBe("copilot:r7:1");
    expect(r.state.feedback).toEqual(["大奖少一点"]);
  });

  it("想改运行中活动的概率：直接拒绝，不进入生成", async () => {
    const { graph, model } = setup();
    const r = await runCopilot(graph, { runId: "r8", input: { request: "把活动 900001 的大奖概率调高一点" } });
    expect(r.state.result?.outcome).toBe("REFUSED");
    expect(r.state.result?.message).toContain("补库存");
    expect(model.calls).toEqual(["copilot_extract"]);
  });

  it("补库存：读当前配置 → 试执行 → 审批 → 提交", async () => {
    const { graph, port } = setup();
    port.views.set(900001, { activityId: 900001, strategyId: 900001, draft: {} as StrategyDraft, configHash: "h".repeat(64), managed: true, state: "open", running: true });
    port.views.get(900001)!.draft = { awards: [{ awardId: 104 }] } as unknown as StrategyDraft;
    const r1 = await runCopilot(graph, { runId: "r9", input: { request: "活动 900001 奖品 104 补库存 100 份" } });
    expect(r1.interrupt?.kind).toBe("APPROVAL");
    const r2 = await runCopilot(graph, { runId: "r9", input: { request: "x" }, resume: approve });
    expect(r2.state.result?.outcome).toBe("APPLIED");
    expect(port.commands[1]!.payload).toMatchObject({ awardId: "104", add: "100" });
  });

  it("不是 Copilot 建的活动：拒绝", async () => {
    const { graph, port } = setup();
    port.views.set(100301, { activityId: 100301, strategyId: 100006, draft: { awards: [] } as unknown as StrategyDraft, configHash: "h", managed: false, state: "open", running: true });
    const r = await runCopilot(graph, { runId: "r10", input: { request: "活动 100301 奖品 104 补库存 100 份" } });
    expect(r.state.result?.outcome).toBe("REFUSED");
  });

  it("试执行被网关拒绝：交给人，不进审批", async () => {
    const { graph, port } = setup();
    port.rejectDryRun = true;
    const r = await runCopilot(graph, { runId: "r11", input: { request: FULL } });
    expect(r.interrupt).toBeNull();
    expect(r.state.result?.outcome).toBe("NEEDS_HUMAN");
    expect(r.state.result?.message).toContain("编号被占用");
  });

  it("回读和预期不一致：不说已生效", async () => {
    const { graph, port } = setup();
    port.wrongAssembly = true;
    await runCopilot(graph, { runId: "r12", input: { request: FULL } });
    const r = await runCopilot(graph, { runId: "r12", input: { request: FULL }, resume: approve });
    expect(r.state.result?.outcome).toBe("FAILED");
    expect(r.state.result?.readback?.consistent).toBe(false);
  });
});
