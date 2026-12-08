import type {
  ActivityConfigResult,
  AwardHold,
  AwardRecord,
  AwardStock,
  AwardTask,
  ChainDecision,
  LedgerEntry,
  OpsEvent,
  QuotaDeduction,
  RaffleOrder,
  StageId,
  TreeDecision,
  Verdict,
} from "@marketpilot/contracts";

// 仿真底座的一份数据集（"大营销抽象层"的表，plan.md M4）
// 行为模拟器生成背景流量，故障注入器在上面注入一个故障；adapter-fake 在它上面实现读端口

type WithUser<T> = T & { userId: string };

export const SCENARIO_IDS = ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8"] as const;
export type ScenarioId = (typeof SCENARIO_IDS)[number];

// 关键证据类型：评测的"证据覆盖率"按它算
export type KeyEvidence = "BREAK" | "EXPECTED_OUTCOME" | "STAGE_STATS" | "CHANGE" | "CONFIG_DEFECT";

// 标准答案
export interface ScenarioAnswer {
  verdict: Verdict;
  // ROOT_CAUSE_FOUND 时的阶段；NO_ISSUE 时为 null
  stage: StageId | null;
  code: string;
  keyEvidence: KeyEvidence[];
}

export interface FakeDataset {
  datasetId: string;
  scenario: ScenarioId;
  seed: number;
  distractor: boolean;
  dataAsOf: string;
  targetUserId: string;
  // 工单原文（演示页和评测都用它）
  ticketText: string;
  // 排查时间窗
  window: { from: string; to: string };
  activity: Omit<ActivityConfigResult, "dataAsOf">;
  assembly: { assembled: boolean; assembledAt: string | null };
  users: string[];
  quota: Record<string, { totalRemaining: number; monthRemaining: number; dayRemaining: number; dayLimit: number }>;
  deductions: WithUser<QuotaDeduction>[];
  orders: WithUser<RaffleOrder>[];
  chain: WithUser<ChainDecision>[];
  tree: WithUser<TreeDecision>[];
  stock: AwardStock[];
  awardRecords: WithUser<AwardRecord>[];
  holds: WithUser<AwardHold>[];
  tasks: WithUser<AwardTask>[];
  ledger: WithUser<LedgerEntry>[];
  riskList: { userId: string; level: "LOW" | "MEDIUM" | "MEDIUM_HIGH" | "HIGH"; listedAt: string; reason: string }[];
  blacklist: string[];
  opsEvents: OpsEvent[];
  // 出奖分布（design §工作流③ 概率类投诉）：仿真器不模拟概率，场景需要时自己给；不给就是没有样本
  drawDistribution?: { sampled: number; excluded: number; cells: { awardId: string; configuredRate: number; drawn: number }[] };
  expected: ScenarioAnswer;
}
