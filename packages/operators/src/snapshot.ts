import type {
  AccountQuotaResult,
  AssemblyStatusResult,
  AwardHold,
  AwardRecord,
  AwardStock,
  AwardTask,
  ChainDecision,
  LedgerEntry,
  RaffleOrder,
  StageId,
  TreeDecision,
} from "@marketpilot/contracts";

// 一个用户在一个活动里的链路快照：基础取证节点把 8 个阶段的读端口结果汇总成它
// 字段为 null 表示这一项没查到（工具失败、熔断），对应阶段记为"未检查"
export interface ChainSnapshot {
  userId: string;
  activityId: string;
  // 数据截至时间：判断"超过 T 分钟""写回窗口"都以它为当前时刻，保证结果可复现
  dataAsOf: string;
  quota: AccountQuotaResult | null;
  orders: RaffleOrder[] | null;
  chain: ChainDecision[] | null;
  tree: TreeDecision[] | null;
  stock: AwardStock[] | null;
  assembly: AssemblyStatusResult | null;
  awardRecords: AwardRecord[] | null;
  holds: AwardHold[] | null;
  tasks: AwardTask[] | null;
  ledger: LedgerEntry[] | null;
}

// 每个阶段的主数据；主数据为 null 的阶段记为未检查
export const STAGE_PRIMARY_DATA: Record<StageId, keyof ChainSnapshot> = {
  S1: "quota",
  S2: "orders",
  S3: "chain",
  S4: "tree",
  S5: "stock",
  S6: "awardRecords",
  S7: "tasks",
  S8: "ledger",
};

// ISO 时间转毫秒
export function ms(iso: string): number {
  return Date.parse(iso);
}
