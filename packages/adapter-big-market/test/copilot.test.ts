import type { StrategyDraft } from "@marketpilot/contracts";
import { createRng, validateDraft } from "@marketpilot/operators";
import { describe, expect, it } from "vitest";
import { CATALOG, CTX, goodDraft } from "./fixtures/drafts.js";
import {
  type AwardExtras,
  baseRowsToDraft,
  baseTreeId,
  type BaseConfigRows,
  draftToBaseRows,
  EMPTY_BLACKLIST_PLACEHOLDER,
  runTree,
  simulateCampaign,
  simulateOutcomes,
} from "../src/index.js";

const IDS = { activityId: 900001, strategyId: 900001, skus: [{ sku: 9001, activityCountId: 9101 }, { sku: 9002, activityCountId: 9102 }] };
const extrasOf = (d: StrategyDraft) =>
  new Map<number, AwardExtras>(d.awards.map((a) => [a.awardId, { costFen: a.costFen, highValue: a.highValue }]));
const BEHAVIOR = { participants: CTX.participants, maxDrawsPerUser: CTX.maxDrawsPerUser, budgetFen: CTX.budgetFen };

describe("草案 ↔ 底座配置行", () => {
  it("写成底座的格式", () => {
    const rows = draftToBaseRows(goodDraft(), IDS);
    expect(rows.raffleActivity.begin_date_time).toBe("2026-11-11 00:00:00");
    expect(rows.strategy.rule_models).toBe("rule_blacklist");
    expect(rows.strategyAward.map((a) => a.award_rate)).toEqual(["0.9000", "0.0600", "0.0300", "0.0100"]);
    expect(rows.strategyAward[2]!.rule_models).toBe("s900001_lock2");
    expect(rows.ruleTreeNode.find((n) => n.tree_id === "s900001_lock2" && n.rule_key === "rule_lock")?.rule_value).toBe("2");
    expect(rows.ruleTreeNode.find((n) => n.rule_key === "rule_luck_award")?.rule_value).toBe("101:1,100");
    // 空黑名单写占位，避免底座解析出错
    expect(rows.strategyRule[0]!.rule_value).toBe(`101:${EMPTY_BLACKLIST_PLACEHOLDER}`);
    expect(rows.raffleActivityCount[1]).toMatchObject({ total_count: 5, day_count: 5, month_count: 5 });
    expect(rows.raffleActivitySku[0]!.product_amount).toBe("5.00");
  });

  it("权重和黑名单都有时按底座顺序写 rule_models", () => {
    const d = goodDraft();
    d.weightTiers = [{ threshold: 5, awardIds: [103, 104] }, { threshold: 10, awardIds: [104] }];
    d.blacklist = { awardId: 101, userIds: ["u1", "u2"] };
    const rows = draftToBaseRows(d, IDS);
    expect(rows.strategy.rule_models).toBe("rule_blacklist,rule_weight");
    expect(rows.strategyRule.map((r) => r.rule_value)).toEqual(["101:u1,u2", "5:103,104 10:104"]);
  });

  it.each([
    ["原样", (d: StrategyDraft) => d],
    ["带权重、黑名单、副标题", (d: StrategyDraft) => {
      d.weightTiers = [{ threshold: 5, awardIds: [103, 104] }];
      d.blacklist = { awardId: 101, userIds: ["u1"] };
      d.awards[1]!.subtitle = "抽 3 次解锁";
      return d;
    }],
    ["没有黑名单、兜底不带积分范围", (d: StrategyDraft) => {
      d.blacklist = null;
      d.trees[0]!.nodes[1]!.fallback = { awardId: 101 };
      return d;
    }],
  ])("来回转换不丢信息：%s", (_name, edit) => {
    const d = edit(goodDraft());
    expect(baseRowsToDraft(draftToBaseRows(d, IDS), extrasOf(d))).toEqual(d);
  });

  it("缺成本信息时不猜", () => {
    const d = goodDraft();
    const extras = extrasOf(d);
    extras.delete(104);
    expect(() => baseRowsToDraft(draftToBaseRows(d, IDS), extras)).toThrow("104");
  });

  it("规则树编号加前缀后不能超过 32 个字符", () => {
    expect(baseTreeId(900001, "x".repeat(20))).toHaveLength(28);
    expect(() => baseTreeId(1234567890123, "x".repeat(20))).toThrow("32");
  });

  it("底座种子里那种'次数锁放行也走兜底'的树，读回来能被 V4 报出", () => {
    // 照底座种子数据的结构造一份（名称是通用的）：次数锁 ALLOW / TAKE_OVER 都连到兜底，库存节点永远到不了
    const rows: BaseConfigRows = draftToBaseRows(goodDraft(), IDS);
    const tid = "s900001_lock2";
    rows.ruleTreeNodeLine = rows.ruleTreeNodeLine.map((l) =>
      l.tree_id === tid && l.rule_node_from === "rule_lock" && l.rule_limit_value === "ALLOW" ? { ...l, rule_node_to: "rule_luck_award" } : l,
    );
    const d = baseRowsToDraft(rows, extrasOf(goodDraft()));
    const r = validateDraft(d, { ...CTX, catalog: CATALOG });
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toContain("LOCK_PASS_TO_FALLBACK");
  });
});

describe("规则树解释器", () => {
  const lock2 = goodDraft().trees[1]!;
  it("次数不够：兜底，不扣库存", () => {
    expect(runTree(lock2, 103, 1, true)).toEqual({ finalAwardId: 101, deducted: false });
  });
  it("次数够、有库存：发抽中的奖品并扣库存", () => {
    expect(runTree(lock2, 103, 2, true)).toEqual({ finalAwardId: 103, deducted: true });
  });
  it("次数够、没库存：走兜底", () => {
    expect(runTree(lock2, 103, 2, false)).toEqual({ finalAwardId: 101, deducted: false });
  });
  it("次数锁是最后一个节点时拿不到奖品", () => {
    const t = { ...lock2, edges: lock2.edges.filter((e) => e.from !== "RULE_LOCK" || e.when !== "TAKE_OVER") };
    expect(runTree(t, 103, 1, true).finalAwardId).toBeNull();
  });
});

describe("成本模拟", () => {
  it("不带次数锁时，10 万次模拟的中奖率和配置概率偏差在 4 个标准差内", () => {
    const d = goodDraft();
    for (const a of d.awards) a.treeId = "base";
    const report = simulateCampaign(d, BEHAVIOR, { replicates: 200 });
    expect(report.simulatedDraws).toBeGreaterThanOrEqual(100_000);
    for (const a of report.awards) {
      const sd = Math.sqrt((a.configuredRate * (1 - a.configuredRate)) / report.simulatedDraws);
      expect(a.tableRate).toBe(a.configuredRate);
      expect(Math.abs(a.finalRate - a.configuredRate)).toBeLessThan(4 * sd);
    }
  });

  it("次数锁：第 1 次抽中的 103、104 改发兜底", () => {
    const report = simulateCampaign(goodDraft(), BEHAVIOR, { replicates: 200 });
    // 平均每人 5 次，第 1 次占 1/5
    const r103 = report.awards.find((a) => a.awardId === 103)!;
    expect(r103.finalRate).toBeCloseTo(0.03 * 0.8, 2);
    expect(report.nonFallbackWinRate).toBeCloseTo(0.06 + 0.04 * 0.8, 2);
  });

  it("库存封顶：超出的部分走兜底，成本不超过最坏成本", () => {
    const report = simulateCampaign(goodDraft(), BEHAVIOR, { replicates: 300 });
    expect(report.totalDraws).toBe(1_000_000);
    const a104 = report.awards.find((a) => a.awardId === 104)!;
    expect(a104.stockOutProbability).toBe(1);
    expect(a104.expectedIssued).toBe(50);
    expect(report.awards.find((a) => a.awardId === 102)!.expectedIssued).toBe(2000);
    expect(report.costFen.worstCase).toBe(201_600_000);
    expect(report.costFen.p95).toBeGreaterThanOrEqual(report.costFen.p50);
    expect(report.costFen.max).toBeLessThanOrEqual(report.costFen.worstCase);
    // 1M 次抽奖几乎都拿到 1–100 分的随机积分，期望约 5050 万分，加上有库存奖品 160 万分
    expect(report.costFen.expected).toBeGreaterThan(50_000_000);
    expect(report.costFen.expected).toBeLessThan(54_000_000);
  });

  it("权重档位不走规则树、不扣库存", () => {
    const d = goodDraft();
    d.weightTiers = [{ threshold: 3, awardIds: [104] }];
    const { categories } = simulateOutcomes(d, { participants: 1, maxDrawsPerUser: 3, avgDrawsPerUser: 3 }, 30_000, createRng(1));
    const tier = categories.find((c) => c.finalAwardId === 104 && c.deductedAwardId === null);
    // 每人正好抽 3 次，第 3 次必中 104
    expect(tier?.share).toBeCloseTo(1 / 3, 6);
  });

  it("同一个种子结果可复现", () => {
    const a = simulateCampaign(goodDraft(), BEHAVIOR, { replicates: 50, simulatedDraws: 10_000 });
    const b = simulateCampaign(goodDraft(), BEHAVIOR, { replicates: 50, simulatedDraws: 10_000 });
    expect(a).toEqual(b);
  });
});
