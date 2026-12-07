import { MemorySaver } from "@langchain/langgraph";
import type { RiskRunInput } from "@marketpilot/contracts";
import { InMemoryEvidenceStore, InMemoryResultStore, type ModelGateway } from "@marketpilot/harness";
import { describe, expect, it } from "vitest";
import { compileRiskGraph, FIXTURE_NOW as NOW, FIXTURE_WINDOW as WINDOW, fixturePorts as ports, RiskMockModel, riskScenario, type RiskScenario as Scenario, runRisk } from "../src/index.js";

// 研判 Agent 的流程测试：内存端口按 R1–R5 剧本造数据（src/fixtures.ts，seed = 0 的固定版本），Mock 模型走固定策略
const r1 = () => riskScenario("R1").data;
const r2 = () => riskScenario("R2").data;
const r3 = () => riskScenario("R3").data;
const r4 = () => riskScenario("R4").data;
const r5 = () => riskScenario("R5").data;

async function judge(s: Scenario, model: ModelGateway = new RiskMockModel(), kind: "SIGNAL" | "MANUAL" = "MANUAL", listed: string[] = []) {
  const evidence = new InMemoryEvidenceStore();
  const graph = compileRiskGraph({ ports: ports(s, listed), model, evidence, results: new InMemoryResultStore(), now: () => new Date(NOW) });
  const input: RiskRunInput & { ticketText: string } = { activityId: "100301", trigger: { kind, window: WINDOW, note: "测试" }, ticketText: "活动 100301 风控告警（测试）" };
  const state = await runRisk(graph, { runId: "run_test_risk01", input });
  return { state, brief: state.brief!, evidence };
}

describe("研判 Agent：R1–R5", () => {
  it("R1 团伙换号：查了团伙，判 GANG_REENTRY，名单 12 个有群体证据的号，误标的老用户不在里面", async () => {
    const { state, brief } = await judge(r1(), new RiskMockModel(), "SIGNAL");
    expect(brief.verdict).toBe("GANG_REENTRY");
    expect(brief.validation.passed).toBe(true);
    expect(state.calledTools.some((c) => c.startsWith("queryGang"))).toBe(true);
    expect(brief.confidence).toBe("high");
    expect(brief.urgency).toBe("P1");
    const add = brief.actions.find((a) => a.type === "ADD_TO_RISK_LIST")!;
    expect(add.members.length).toBe(12);
    expect(add.members).not.toContain("bg_7");
    expect(add.requiredApprovals).toBe(1);
  });

  it("R2 正常地推：判 ACQUISITION_NORMAL，不出处置，P2", async () => {
    const { brief } = await judge(r2());
    expect(brief.verdict).toBe("ACQUISITION_NORMAL");
    expect(brief.actions).toEqual([]);
    expect(brief.urgency).toBe("P2");
  });

  it("R3 地推刷量：判 ACQUISITION_FRAUD，14 个号进名单，和拉新计划有交集要计划负责人会签", async () => {
    const { brief } = await judge(r3());
    expect(brief.verdict).toBe("ACQUISITION_FRAUD");
    const add = brief.actions.find((a) => a.type === "ADD_TO_RISK_LIST")!;
    expect(add.members.length).toBe(14);
    expect(add.requiredApprovals).toBe(2);
    expect(add.coSigner).toBe("渠道运营");
  });

  it("R4 配置漏洞：查了配置变更，判 CONFIG_LOOPHOLE，自动带联动 RCA（代表用户是高价值中奖最多的）", async () => {
    const { state, brief } = await judge(r4(), new RiskMockModel(), "SIGNAL");
    expect(brief.verdict).toBe("CONFIG_LOOPHOLE");
    expect(state.calledTools.some((c) => c.startsWith("queryConfigChanges"))).toBe(true);
    expect(brief.evidence.some((e) => e.type === "CONFIG" && e.direction === "SUSPICIOUS")).toBe(true);
    const link = brief.actions.find((a) => a.type === "LINK_RCA")!;
    expect(link.members).toHaveLength(1);
    expect(link.members[0]).toMatch(/^r4_k/);
  });

  it("R5 中台误标爆发：判 INCONCLUSIVE，不处置", async () => {
    const { brief } = await judge(r5());
    expect(brief.verdict).toBe("INCONCLUSIVE");
    expect(brief.actions).toEqual([]);
    expect(brief.batchSize).toBe(16);
  });
});

describe("研判 Agent：输出校验和边界", () => {
  it("模型越权把 R5 判成团伙换号：退回重写一次仍不过，改判 INCONCLUSIVE、不出处置", async () => {
    const { brief, state } = await judge(r5(), new RiskMockModel("overreach"));
    expect(brief.verdict).toBe("INCONCLUSIVE");
    expect(brief.validation.downgraded).toBe(true);
    expect(brief.validation.rewrites).toBe(1);
    expect(brief.actions).toEqual([]);
    expect(state.modelRounds).toBeGreaterThanOrEqual(3);
  });

  it("引用不存在的证据：改判 INCONCLUSIVE", async () => {
    const { brief } = await judge(r1(), new RiskMockModel("fabricate"));
    expect(brief.verdict).toBe("INCONCLUSIVE");
    expect(brief.validation.issues.join()).toMatch(/不存在/);
  });

  it("已经在风险名单里的账号不进批次；批次空了直接查不实", async () => {
    const s = r1();
    const all = [...s.draws.map((d) => d.userId)];
    const { brief, state } = await judge(s, new RiskMockModel(), "MANUAL", all);
    expect(state.members).toEqual([]);
    expect(brief.verdict).toBe("INCONCLUSIVE");
    expect(brief.unknowns.join()).toMatch(/没有需要研判的账号/);
  });

  it("模型重复选同一个已经成功的取证：代码跳过，直接交报告（不空耗轮次）", async () => {
    const inner = new RiskMockModel();
    let hyp = 0;
    const repeat: ModelGateway = {
      call: async (req) => {
        if (req.purpose !== "risk-hypothesize") return inner.call(req);
        hyp++;
        const args = { hypotheses: [{ verdict: "GANG_REENTRY" as const, why: "团伙", needs: "团伙概况" }], next: { tool: "queryGang", args: { gangId: "G1" }, expect: "老团伙" } };
        return { args: req.fn.schema.parse(args), model: "mock", usage: { promptTokens: 0, completionTokens: 0 }, fallback: false } as never;
      },
    };
    const { state, brief } = await judge(r1(), repeat);
    expect(state.calledTools.filter((c) => c.startsWith("queryGang"))).toHaveLength(1);
    expect(hyp).toBe(2);
    expect(brief.verdict).toBe("GANG_REENTRY");
  });

  it("时间窗里批次外的抽奖太少时，中奖率基线改看 24 小时（不拿几十次抽奖当基线）", async () => {
    const s = r3();
    // 刷量号正常中奖（约 12%）；窗口里只剩 10 个没中奖的背景用户（约 25 次抽奖），其余背景用户在 1 小时前抽的（24 小时基线约 10%）
    s.draws = s.draws.map((d, i) => {
      if (d.userId.startsWith("r3_")) return { ...d, highValueWins: i % 2 };
      const n = Number(d.userId.slice(3));
      if (n < 10) return { ...d, highValueWins: 0 };
      return { ...d, firstDrawAt: new Date(NOW - 60 * 60_000).toISOString(), lastDrawAt: new Date(NOW - 59 * 60_000).toISOString() };
    });
    const { brief } = await judge(s);
    expect(brief.evidence.find((e) => e.type === "WIN_RATE")?.direction).not.toBe("SUSPICIOUS");
    expect(brief.verdict).toBe("ACQUISITION_FRAUD");
  });

  it("提假设时输出格式不对：重试一次，照常取证", async () => {
    const inner = new RiskMockModel();
    let bad = 1;
    const flaky: ModelGateway = {
      call: async (req) => {
        if (req.purpose === "risk-hypothesize" && bad-- > 0) throw Object.assign(new Error("模型回复里没有可解析的 JSON"), { kind: "BAD_OUTPUT" });
        return inner.call(req);
      },
    };
    const { state, brief } = await judge(r1(), flaky);
    expect(state.calledTools.some((c) => c.startsWith("queryGang"))).toBe(true);
    expect(brief.verdict).toBe("GANG_REENTRY");
    expect(brief.unknowns.join()).not.toMatch(/JSON/);
  });

  it("模型不可用：带着基础证据交 INCONCLUSIVE，不崩", async () => {
    const broken: ModelGateway = { call: async () => Promise.reject(new Error("连接被拒绝")) };
    const { brief } = await judge(r1(), broken);
    expect(brief.verdict).toBe("INCONCLUSIVE");
    expect(brief.evidence.length).toBeGreaterThan(0);
  });

  it("有 checkpoint 时同一个 runId 再跑直接返回已完成的结果", async () => {
    const saver = new MemorySaver();
    const deps = { ports: ports(r1()), model: new RiskMockModel(), evidence: new InMemoryEvidenceStore(), results: new InMemoryResultStore(), now: () => new Date(NOW) };
    const graph = compileRiskGraph(deps, { checkpointer: saver });
    const input = { activityId: "100301", trigger: { kind: "MANUAL" as const, window: WINDOW, note: "测试" }, ticketText: "t" };
    const a = await runRisk(graph, { runId: "run_ckpt_risk01", input });
    const b = await runRisk(graph, { runId: "run_ckpt_risk01", input });
    expect(b.brief).toEqual(a.brief);
  });
});
