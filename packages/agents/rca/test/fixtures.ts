import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type MarketingReadPort,
  type OpsEvent,
  PortError,
  type StageStatsResult,
} from "@marketpilot/contracts";
import { type ChainSnapshot, loadOntology } from "@marketpilot/operators";

// RCA 单测用的桩读端口：agents 不能依赖 adapter-fake（边界规则），这里用最小的链路快照造一个。
// 完整的 F1–F8 端到端由 packages/eval 用仿真底座跑。

export const AT = (hhmmss: string) => `2026-11-20T${hhmmss}.000Z`;
export const DATA_AS_OF = AT("10:40:00");

export const ontology = loadOntology(readFileSync(fileURLToPath(new URL("../../../operators/src/ontology/chain.yaml", import.meta.url)), "utf8"));

function healthy(): ChainSnapshot {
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
      { orderId: "o1", at: AT("10:00:03"), path: ["lock", "stock"], outcome: "AWARD", fallbackReason: null, stockDeducted: true, candidateAwardId: "102", awardId: "102" },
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
    tasks: [{ taskId: "t1", orderId: "o1", awardId: "102", createdAt: AT("10:00:05"), updatedAt: AT("10:00:07"), state: "COMPLETED", retryCount: 0 }],
    ledger: [{ ledgerId: "l1", orderId: "o1", awardId: "102", at: AT("10:00:07"), amount: 50 }],
  };
}

// F1：发奖消费者下线，任务卡在创建态
export function F1(): ChainSnapshot {
  const s = healthy();
  s.tasks = [{ taskId: "t1", orderId: "o1", awardId: "102", createdAt: AT("10:00:05"), updatedAt: AT("10:00:05"), state: "CREATE", retryCount: 0 }];
  s.awardRecords = [{ orderId: "o1", awardId: "102", at: AT("10:00:04"), state: "CREATE", isFallback: false }];
  s.ledger = [];
  return s;
}

// F3：次数锁未解锁走兜底（预期结果）
export function F3(): ChainSnapshot {
  const s = healthy();
  s.quota = { ...s.quota!, dayRemaining: 0, deductions: [{ deductId: "d1", at: AT("10:00:00"), orderId: "o1", dayRemainingAfter: 0 }] };
  s.tree = [
    { orderId: "o1", at: AT("10:00:03"), path: ["lock", "luck"], outcome: "FALLBACK", fallbackReason: "QUOTA_LOCK", stockDeducted: false, candidateAwardId: "102", awardId: "101" },
  ];
  s.stock = [{ awardId: "102", initialStock: 100, redisRemaining: 100, dbRemaining: 100, deductLogCount: 0, lastDeductAt: null, slotLocks: [] }];
  s.awardRecords = [{ orderId: "o1", awardId: "101", at: AT("10:00:04"), state: "COMPLETED", isFallback: true }];
  s.tasks = [{ taskId: "t1", orderId: "o1", awardId: "101", createdAt: AT("10:00:05"), updatedAt: AT("10:00:07"), state: "COMPLETED", retryCount: 0 }];
  s.ledger = [{ ledgerId: "l1", orderId: "o1", awardId: "101", at: AT("10:00:07"), amount: 1 }];
  return s;
}

export const F1_OPS: OpsEvent[] = [
  { eventId: "op1", at: AT("09:58:00"), type: "CONSUMER_OFFLINE", target: "award-consumer", detail: "发奖消费者组全部实例下线" },
  { eventId: "op2", at: AT("10:20:00"), type: "DEPLOY", target: "web", detail: "前端发布" },
];

export const F1_STATS: StageStatsResult = {
  dataAsOf: DATA_AS_OF,
  stage: "S7",
  totalUsers: 200,
  anomalousUsers: 37,
  anomalyDefinition: "发奖任务创建后超过 5 分钟仍未完成",
};

export interface StubOptions {
  stats?: StageStatsResult;
  ops?: OpsEvent[];
  // 每个方法被调用的次数
  counter?: Map<string, number>;
}

export function stubPort(s: ChainSnapshot, o: StubOptions = {}): MarketingReadPort {
  const hit = (m: string) => o.counter?.set(m, (o.counter.get(m) ?? 0) + 1);
  const d = { dataAsOf: s.dataAsOf };
  return {
    async getAccountQuota() {
      hit("getAccountQuota");
      return s.quota!;
    },
    async getRaffleOrder() {
      hit("getRaffleOrder");
      return { ...d, orders: s.orders! };
    },
    async getChainDecision() {
      hit("getChainDecision");
      return { ...d, decisions: s.chain! };
    },
    async getTreeDecision() {
      hit("getTreeDecision");
      return { ...d, decisions: s.tree! };
    },
    async getStockSnapshot() {
      hit("getStockSnapshot");
      return { ...d, awards: s.stock! };
    },
    async getAwardRecord() {
      hit("getAwardRecord");
      return { ...d, records: s.awardRecords! };
    },
    async getAwardTask() {
      hit("getAwardTask");
      return { ...d, tasks: s.tasks! };
    },
    async getRewardLedger() {
      hit("getRewardLedger");
      return { ...d, entries: s.ledger! };
    },
    async getActivityConfig() {
      throw new PortError("NOT_FOUND", "桩端口没有配置数据");
    },
    async getAssemblyStatus() {
      hit("getAssemblyStatus");
      return s.assembly!;
    },
    async getRiskListMembership() {
      return { ...d, listed: false, level: null, listedAt: null, reason: null };
    },
    async getAwardHold() {
      hit("getAwardHold");
      return { ...d, holds: s.holds! };
    },
    async getStageStats() {
      hit("getStageStats");
      if (!o.stats) throw new PortError("NOT_FOUND", "没有统计");
      return o.stats;
    },
    async getOpsEvents() {
      hit("getOpsEvents");
      return { ...d, events: o.ops ?? [] };
    },
    async getDrawDistribution() {
      hit("getDrawDistribution");
      return { ...d, activityId: "100301", sampled: 0, excluded: 0, cells: [] };
    },
  };
}

export const TICKET = "用户 u_target 反馈：今天上午 10 点在活动 a1 抽中了奖品，到现在还没到账，请帮忙查一下。";
