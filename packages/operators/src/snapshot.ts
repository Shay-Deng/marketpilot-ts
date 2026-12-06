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

// ---------- 只看用户指明的那一次抽奖 ----------

// 抽奖页带来的抽奖时间（有 1 秒左右的换算误差）和用户看到的奖品 → 时间窗里对应的那一笔订单
// 奖品对得上的订单优先，再取离抽奖时间最近的；没有订单返回 null
export function pickDrawOrder(orders: RaffleOrder[], records: AwardRecord[], drawAt: string, awardId?: string): string | null {
  if (orders.length === 0) return null;
  const t = Date.parse(drawAt);
  const awardOf = new Map(records.map((r) => [r.orderId, r.awardId]));
  const matched = awardId ? orders.filter((o) => awardOf.get(o.orderId) === awardId) : [];
  const pool = matched.length > 0 ? matched : orders;
  let best = pool[0]!;
  for (const o of pool) if (Math.abs(Date.parse(o.at) - t) < Math.abs(Date.parse(best.at) - t)) best = o;
  return best.orderId;
}

// 快照收窄到一笔订单：每个阶段只留这笔订单的记录；账户余额、库存、装配状态是全局的，保留
// 没查到的阶段（null）保持 null，仍记为未检查
export function narrowToOrder(s: ChainSnapshot, orderId: string): ChainSnapshot {
  const only = <T extends { orderId: string | null }>(xs: T[] | null) => (xs === null ? null : xs.filter((x) => x.orderId === orderId));
  return {
    ...s,
    quota: s.quota === null ? null : { ...s.quota, deductions: only(s.quota.deductions)! },
    orders: only(s.orders),
    chain: only(s.chain),
    tree: only(s.tree),
    awardRecords: only(s.awardRecords),
    holds: only(s.holds),
    tasks: only(s.tasks),
    ledger: only(s.ledger),
  };
}
