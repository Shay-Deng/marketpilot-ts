// F1–F8 的标准链路快照（plan.md M2：单测先行）
// 先造一份健康的基线：用户 u_target 在 10:00 抽中奖品 102（50 积分），7 秒后入账；
// 每个场景在基线上改动最少的字段来注入故障，便于看清"哪条记录打破了哪条不变量"。
import type { ChainSnapshot } from "../../src/snapshot.js";

export const AT = (hhmmss: string) => `2026-11-20T${hhmmss}.000Z`;

export const DATA_AS_OF = AT("10:40:00");

export function healthy(): ChainSnapshot {
  return {
    userId: "u_target",
    activityId: "a1",
    dataAsOf: DATA_AS_OF,
    quota: {
      dataAsOf: DATA_AS_OF,
      totalRemaining: 9,
      monthRemaining: 9,
      dayRemaining: 2,
      dayLimit: 3,
      deductions: [{ deductId: "d1", at: AT("10:00:00"), orderId: "o1", dayRemainingAfter: 2 }],
    },
    orders: [{ orderId: "o1", at: AT("10:00:01"), state: "USED", strategyId: "s1" }],
    chain: [{ orderId: "o1", at: AT("10:00:02"), node: "WEIGHT", takeover: false, awardId: null }],
    tree: [
      {
        orderId: "o1",
        at: AT("10:00:03"),
        path: ["lock", "stock"],
        outcome: "AWARD",
        fallbackReason: null,
        stockDeducted: true,
        candidateAwardId: "102",
        awardId: "102",
      },
    ],
    stock: [
      {
        awardId: "102",
        initialStock: 100,
        redisRemaining: 99,
        dbRemaining: 99,
        deductLogCount: 1,
        lastDeductAt: AT("10:00:03"),
        slotLocks: [{ slotKey: "102_99", at: AT("10:00:03"), orderId: "o1" }],
      },
    ],
    assembly: { dataAsOf: DATA_AS_OF, activityId: "a1", assembled: true, assembledAt: AT("09:00:00") },
    awardRecords: [{ orderId: "o1", awardId: "102", at: AT("10:00:04"), state: "COMPLETED", isFallback: false }],
    holds: [],
    tasks: [
      {
        taskId: "t1",
        orderId: "o1",
        awardId: "102",
        createdAt: AT("10:00:05"),
        updatedAt: AT("10:00:07"),
        state: "COMPLETED",
        retryCount: 0,
      },
    ],
    ledger: [{ ledgerId: "l1", orderId: "o1", awardId: "102", at: AT("10:00:07"), amount: 50 }],
  };
}

// 把"走了兜底奖品 101"的下游记录（中奖、任务、入账）都改成兜底奖品并正常完成
function settleFallback(s: ChainSnapshot): void {
  s.awardRecords = [{ orderId: "o1", awardId: "101", at: AT("10:00:04"), state: "COMPLETED", isFallback: true }];
  s.tasks = [
    { taskId: "t1", orderId: "o1", awardId: "101", createdAt: AT("10:00:05"), updatedAt: AT("10:00:07"), state: "COMPLETED", retryCount: 0 },
  ];
  s.ledger = [{ ledgerId: "l1", orderId: "o1", awardId: "101", at: AT("10:00:07"), amount: 1 }];
}

// F1 停掉发奖消费者，任务卡在创建态 → ROOT_CAUSE · S7
export function F1(): ChainSnapshot {
  const s = healthy();
  s.tasks = [
    { taskId: "t1", orderId: "o1", awardId: "102", createdAt: AT("10:00:05"), updatedAt: AT("10:00:05"), state: "CREATE", retryCount: 0 },
  ];
  s.awardRecords = [{ orderId: "o1", awardId: "102", at: AT("10:00:04"), state: "CREATE", isFallback: false }];
  s.ledger = [];
  return s;
}

// F2 手工改小 Redis 库存：用户抽到 102 时 Redis 显示售罄而走兜底 → ROOT_CAUSE · S5
export function F2(): ChainSnapshot {
  const s = healthy();
  s.tree = [
    {
      orderId: "o1",
      at: AT("10:00:03"),
      path: ["lock", "stock", "luck"],
      outcome: "FALLBACK",
      fallbackReason: "STOCK_EMPTY",
      stockDeducted: false,
      candidateAwardId: "102",
      awardId: "101",
    },
  ];
  // 已经扣了 40 次，数据库剩 60，但 Redis 被人工改成 0：减少量 100 ≠ 流水 40
  s.stock = [
    { awardId: "102", initialStock: 100, redisRemaining: 0, dbRemaining: 60, deductLogCount: 40, lastDeductAt: AT("09:50:00"), slotLocks: [] },
  ];
  settleFallback(s);
  return s;
}

// F3 次数锁：用户抽奖次数没到解锁门槛，走了兜底 → NO_ISSUE（S4 预期结果）
export function F3(): ChainSnapshot {
  const s = healthy();
  s.quota = { ...s.quota!, dayRemaining: 0, deductions: [{ deductId: "d1", at: AT("10:00:00"), orderId: "o1", dayRemainingAfter: 0 }] };
  s.tree = [
    {
      orderId: "o1",
      at: AT("10:00:03"),
      path: ["lock", "luck"],
      outcome: "FALLBACK",
      fallbackReason: "QUOTA_LOCK",
      stockDeducted: false,
      candidateAwardId: "102",
      awardId: "101",
    },
  ];
  s.stock = [
    { awardId: "102", initialStock: 100, redisRemaining: 100, dbRemaining: 100, deductLogCount: 0, lastDeductAt: null, slotLocks: [] },
  ];
  settleFallback(s);
  return s;
}

// F4 规则树连线配错：库存扣减成功却连到兜底 → ROOT_CAUSE · S4
export function F4(): ChainSnapshot {
  const s = healthy();
  s.tree = [
    {
      orderId: "o1",
      at: AT("10:00:03"),
      path: ["lock", "stock", "luck"],
      outcome: "FALLBACK",
      fallbackReason: null,
      stockDeducted: true,
      candidateAwardId: "102",
      awardId: "101",
    },
  ];
  settleFallback(s);
  return s;
}

// F5 活动未装配就开放：Redis 没有库存 key，按售罄处理 → ROOT_CAUSE · S5（ASSEMBLY_MISSING）
export function F5(): ChainSnapshot {
  const s = F2();
  s.assembly = { dataAsOf: DATA_AS_OF, activityId: "a1", assembled: false, assembledAt: null };
  s.stock = [
    { awardId: "102", initialStock: 100, redisRemaining: null, dbRemaining: 100, deductLogCount: 0, lastDeductAt: null, slotLocks: [] },
  ];
  return s;
}

// F6 用户在黑名单：责任链接管，不进规则树 → NO_ISSUE（S3 接管）
export function F6(): ChainSnapshot {
  const s = healthy();
  s.chain = [{ orderId: "o1", at: AT("10:00:02"), node: "BLACKLIST", takeover: true, awardId: "101" }];
  s.tree = [];
  s.stock = [];
  settleFallback(s);
  return s;
}

// F7 用户在活动风险名单：风险名单节点接管 → NO_ISSUE
export function F7(): ChainSnapshot {
  const s = F6();
  s.chain = [{ orderId: "o1", at: AT("10:00:02"), node: "RISK_LIST", takeover: true, awardId: "101" }];
  return s;
}

// F8 高价值奖品在待发放表里等复核，仍在复核时限内 → NO_ISSUE
export function F8(): ChainSnapshot {
  const s = healthy();
  s.tree = [
    {
      orderId: "o1",
      at: AT("10:00:03"),
      path: ["lock", "stock"],
      outcome: "AWARD",
      fallbackReason: null,
      stockDeducted: true,
      candidateAwardId: "105",
      awardId: "105",
    },
  ];
  s.stock = [
    {
      awardId: "105",
      initialStock: 10,
      redisRemaining: 9,
      dbRemaining: 9,
      deductLogCount: 1,
      lastDeductAt: AT("10:00:03"),
      slotLocks: [{ slotKey: "105_9", at: AT("10:00:03"), orderId: "o1" }],
    },
  ];
  s.awardRecords = [{ orderId: "o1", awardId: "105", at: AT("10:00:04"), state: "CREATE", isFallback: false }];
  s.holds = [{ orderId: "o1", awardId: "105", status: "REVIEW", createdAt: AT("10:00:04"), releaseAt: AT("12:00:04") }];
  s.tasks = [];
  s.ledger = [];
  return s;
}

export const SCENARIOS = { F1, F2, F3, F4, F5, F6, F7, F8 } as const;

// 每个场景的标准答案：断点类型、阶段、故障码
export const EXPECTED = {
  F1: { kind: "FAULT", stage: "S7", code: "AWARD_TASK_STUCK" },
  F2: { kind: "FAULT", stage: "S5", code: "STOCK_MISMATCH" },
  F3: { kind: "EXPECTED", stage: "S4", code: "QUOTA_LOCK_FALLBACK" },
  F4: { kind: "FAULT", stage: "S4", code: "TREE_MISWIRED" },
  F5: { kind: "FAULT", stage: "S5", code: "ASSEMBLY_MISSING" },
  F6: { kind: "EXPECTED", stage: "S3", code: "BLACKLIST_TAKEOVER" },
  F7: { kind: "EXPECTED", stage: "S3", code: "RISK_LIST_TAKEOVER" },
  F8: { kind: "EXPECTED", stage: "S6", code: "AWARD_ON_HOLD" },
} as const;
