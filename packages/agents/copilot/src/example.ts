import type { StrategyDraft } from "@marketpilot/contracts";

// 给生成模型看的完整示例（plan-phase2.md M11）：便宜的模型照着结构写，规则树最容易写错。
// 测试里会用 V1–V7 校验它本身必须全部通过（示例场景：预算 1 万元、1000 人、每人最多 5 次）
export const EXAMPLE_SPEC = { budgetFen: 1_000_000, expectedParticipants: 1000, maxDrawsPerUser: 5 };

export const EXAMPLE_DRAFT: StrategyDraft = {
  name: "示例抽奖",
  description: "示例：随机积分兜底，两档奖品，大奖抽满 3 次才解锁",
  beginAt: "2026-12-11T16:00:00Z",
  endAt: "2026-12-13T16:00:00Z",
  skus: [{ draws: 1, priceCredits: 10, stock: 100_000 }],
  awards: [
    // 兜底奖品：随机积分，最高 100 分；兜底按"每次抽奖都拿到最高成本"计入最坏成本（1000 人 × 5 次 × 100 分 = 5000 元）
    { awardId: 101, title: "随机积分", stock: 5000, rate: 0.92, treeId: "base", costFen: { minFen: 1, maxFen: 100 }, highValue: false },
    { awardId: 102, title: "5次使用", stock: 300, rate: 0.06, treeId: "base", costFen: { minFen: 500, maxFen: 500 }, highValue: false },
    { awardId: 103, title: "10次使用", stock: 100, rate: 0.02, treeId: "lock3", costFen: { minFen: 1000, maxFen: 1000 }, highValue: true },
  ],
  trees: [
    // 普通奖品：先扣库存，库存不足（ALLOW）走兜底
    {
      treeId: "base",
      root: "RULE_STOCK",
      nodes: [{ key: "RULE_STOCK" }, { key: "RULE_LUCK_AWARD", fallback: { awardId: 101, creditMin: 1, creditMax: 100 } }],
      edges: [{ from: "RULE_STOCK", to: "RULE_LUCK_AWARD", when: "ALLOW" }],
    },
    // 大奖：当天抽满 3 次才放行（ALLOW → 扣库存），没抽满（TAKE_OVER）走兜底
    {
      treeId: "lock3",
      root: "RULE_LOCK",
      nodes: [{ key: "RULE_LOCK", lockCount: 3 }, { key: "RULE_STOCK" }, { key: "RULE_LUCK_AWARD", fallback: { awardId: 101, creditMin: 1, creditMax: 100 } }],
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
