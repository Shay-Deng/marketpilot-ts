import type { AwardCatalogEntry, StrategyDraft } from "@marketpilot/contracts";

// Copilot 测试草案（plan-phase2.md M10）。和 operators/test/fixtures/drafts.ts 相同：跨包不能引测试文件，所以复制一份
// 一份能通过全部校验的"双11"方案：随机积分兜底，三档奖品，一个次数锁；权重档位由各用例自己加

export const CATALOG: AwardCatalogEntry[] = [
  { awardId: 101, awardKey: "user_credit_random", config: "1,100", desc: "随机积分", deliverable: true, randomCredit: true },
  { awardId: 102, awardKey: "openai_use_count", config: "5", desc: "使用次数", deliverable: true, randomCredit: false },
  { awardId: 103, awardKey: "openai_use_count", config: "10", desc: "使用次数", deliverable: true, randomCredit: false },
  { awardId: 104, awardKey: "openai_use_count", config: "20", desc: "使用次数", deliverable: true, randomCredit: false },
  // 底座没有这类奖品的发放实现
  { awardId: 105, awardKey: "openai_model", config: "gpt-4", desc: "模型", deliverable: false, randomCredit: false },
];

export function goodDraft(): StrategyDraft {
  return {
    name: "双11积分抽奖",
    description: "双11当天积分抽奖",
    beginAt: "2026-11-10T16:00:00Z",
    endAt: "2026-11-11T16:00:00Z",
    skus: [
      { draws: 1, priceCredits: 5, stock: 1_000_000 },
      { draws: 5, priceCredits: 20, stock: 200_000 },
    ],
    awards: [
      { awardId: 101, title: "随机积分", stock: 1_000_000, rate: 0.9, treeId: "base", costFen: { minFen: 1, maxFen: 100 }, highValue: false },
      { awardId: 102, title: "5次使用", stock: 2000, rate: 0.06, treeId: "base", costFen: { minFen: 500, maxFen: 500 }, highValue: false },
      { awardId: 103, title: "10次使用", stock: 500, rate: 0.03, treeId: "lock2", costFen: { minFen: 1000, maxFen: 1000 }, highValue: false },
      { awardId: 104, title: "20次使用", stock: 50, rate: 0.01, treeId: "lock2", costFen: { minFen: 2000, maxFen: 2000 }, highValue: true },
    ],
    trees: [
      {
        treeId: "base",
        root: "RULE_STOCK",
        nodes: [{ key: "RULE_STOCK" }, { key: "RULE_LUCK_AWARD", fallback: { awardId: 101, creditMin: 1, creditMax: 100 } }],
        edges: [{ from: "RULE_STOCK", to: "RULE_LUCK_AWARD", when: "ALLOW" }],
      },
      {
        treeId: "lock2",
        root: "RULE_LOCK",
        nodes: [
          { key: "RULE_LOCK", lockCount: 2 },
          { key: "RULE_STOCK" },
          { key: "RULE_LUCK_AWARD", fallback: { awardId: 101, creditMin: 1, creditMax: 100 } },
        ],
        edges: [
          { from: "RULE_LOCK", to: "RULE_STOCK", when: "ALLOW" },
          { from: "RULE_LOCK", to: "RULE_LUCK_AWARD", when: "TAKE_OVER" },
          { from: "RULE_STOCK", to: "RULE_LUCK_AWARD", when: "ALLOW" },
        ],
      },
    ],
    weightTiers: [],
    blacklist: { awardId: 101, userIds: [] },
  };
}

// 校验上下文：预算 250 万元、20 万人、每人最多 10 次
// 最坏成本 = 有库存奖品 160 万分 + 200 万次抽奖都拿到 100 分兜底 2 亿分 = 2.016 亿分
export const CTX = {
  budgetFen: 250_000_000,
  participants: 200_000,
  maxDrawsPerUser: 10,
  catalog: CATALOG,
};
