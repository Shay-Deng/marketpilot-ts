import { describe, expect, it } from "vitest";
import {
  AddStockPayload,
  CopilotResume,
  CampaignSpec,
  ExtendEndPayload,
  SimulationReport,
  StrategyDraft,
  SubmitStrategyConfigPayload,
  ValidationReport,
} from "./index.js";

// 一份最小的合法草案：两个奖品，一棵"扣库存 → 失败走兜底"的树
const draft = {
  name: "双11抽奖",
  description: "积分抽奖",
  beginAt: "2026-11-10T16:00:00Z",
  endAt: "2026-11-11T16:00:00Z",
  skus: [{ draws: 1, priceCredits: 5, stock: 100000 }],
  awards: [
    { awardId: 101, title: "随机积分", stock: 100000, rate: 0.97, treeId: "t1", costFen: { minFen: 1, maxFen: 100 } },
    { awardId: 104, title: "台灯", stock: 10, rate: 0.03, treeId: "t1", costFen: { minFen: 9900, maxFen: 9900 }, highValue: true },
  ],
  trees: [
    {
      treeId: "t1",
      root: "RULE_STOCK",
      nodes: [{ key: "RULE_STOCK" }, { key: "RULE_LUCK_AWARD", fallback: { awardId: 101, creditMin: 1, creditMax: 100 } }],
      edges: [{ from: "RULE_STOCK", to: "RULE_LUCK_AWARD", when: "ALLOW" }],
    },
  ],
  blacklist: null,
};

describe("Copilot 契约", () => {
  it("合法草案能解析，weightTiers、highValue 有默认值", () => {
    const d = StrategyDraft.parse(draft);
    expect(d.weightTiers).toEqual([]);
    expect(d.awards[0]!.highValue).toBe(false);
  });

  it("草案：概率超过 1、树 id 超过 32 字、成本区间反了都不合法", () => {
    const bad = (patch: (d: typeof draft) => unknown) => {
      const copy = structuredClone(draft);
      patch(copy);
      return StrategyDraft.safeParse(copy).success;
    };
    expect(bad((d) => (d.awards[0]!.rate = 1.2))).toBe(false);
    expect(bad((d) => (d.awards[0]!.rate = 0))).toBe(false);
    expect(bad((d) => (d.trees[0]!.treeId = "x".repeat(21)))).toBe(false);
    expect(bad((d) => (d.trees[0]!.treeId = "a-b"))).toBe(false);
    expect(bad((d) => (d.awards[1]!.costFen = { minFen: 10, maxFen: 1 }))).toBe(false);
    expect(bad((d) => (d.awards = []))).toBe(false);
  });

  it("需求：开始时间必须早于结束时间；奖品和人群说明有默认值", () => {
    const spec = {
      name: "双11",
      budgetFen: 5_000_000,
      beginAt: "2026-11-10T16:00:00Z",
      endAt: "2026-11-11T16:00:00Z",
      expectedParticipants: 200000,
      maxDrawsPerUser: 10,
    };
    const s = CampaignSpec.parse(spec);
    expect(s.prizes).toEqual([]);
    expect(s.audienceNotes).toEqual([]);
    expect(CampaignSpec.safeParse({ ...spec, endAt: spec.beginAt }).success).toBe(false);
    expect(CampaignSpec.safeParse({ ...spec, budgetFen: 0 }).success).toBe(false);
  });

  it("命令 payload 是平铺的字符串：新建活动必须是 NEW；补库存、延期带当前配置哈希", () => {
    const h = "a".repeat(64);
    expect(SubmitStrategyConfigPayload.safeParse({ rows: "{}", extras: "{}", expectedConfigHash: "NEW" }).success).toBe(true);
    expect(SubmitStrategyConfigPayload.safeParse({ rows: "{}", extras: "{}", expectedConfigHash: h }).success).toBe(false);
    expect(AddStockPayload.safeParse({ activityId: "900001", awardId: "104", add: "10", expectedConfigHash: h }).success).toBe(true);
    expect(AddStockPayload.safeParse({ activityId: "900001", awardId: 104, add: "10", expectedConfigHash: h }).success).toBe(false);
    expect(ExtendEndPayload.safeParse({ activityId: "900001", newEndAt: "2026-12-01 00:00:00", expectedConfigHash: h }).success).toBe(true);
    expect(ExtendEndPayload.safeParse({ activityId: "900001", newEndAt: "2026-12-01T00:00:00Z", expectedConfigHash: h }).success).toBe(false);
  });

  it("Copilot 的反问 / 审批回复", () => {
    expect(CopilotResume.safeParse({ kind: "ANSWER", text: "预算 5 万" }).success).toBe(true);
    expect(CopilotResume.safeParse({ kind: "DECISION", decision: "APPROVE", approver: "ops", ticket: "t" }).success).toBe(true);
    expect(CopilotResume.safeParse({ kind: "DECISION", decision: "MAYBE", approver: "ops" }).success).toBe(false);
  });

  it("校验报告和模拟报告的形状", () => {
    expect(
      ValidationReport.safeParse({
        ok: false,
        issues: [{ rule: "V2", code: "RATE_SUM", severity: "ERROR", path: "awards", message: "概率和不等于 1" }],
      }).success,
    ).toBe(true);
    expect(
      ValidationReport.safeParse({ ok: true, issues: [{ rule: "V9", code: "X", severity: "ERROR", path: "", message: "x" }] })
        .success,
    ).toBe(false);
    expect(
      SimulationReport.safeParse({
        simulatedDraws: 100000,
        totalDraws: 1000000,
        replicates: 1000,
        seed: 1,
        awards: [
          { awardId: 104, configuredRate: 0.03, tableRate: 0.03, finalRate: 0.03, expectedIssued: 10, stockOutProbability: 1 },
        ],
        nonFallbackWinRate: 0.03,
        costFen: { expected: 1, p50: 1, p95: 2, max: 3, worstCase: 4 },
        budgetFen: 100,
      }).success,
    ).toBe(true);
  });
});
