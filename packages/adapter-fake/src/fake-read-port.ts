import {
  type AccountQuotaResult,
  type ActivityConfigResult,
  type ActivityQuery,
  type ActivityWindowQuery,
  type AssemblyStatusResult,
  type AwardHoldResult,
  type AwardRecordResult,
  type AwardTaskResult,
  type ChainDecisionResult,
  type DrawDistributionResult,
  type MarketingReadPort,
  type OpsEventsResult,
  PortError,
  type RaffleOrderResult,
  type RewardLedgerResult,
  type RiskListMembershipResult,
  type RiskListQuery,
  type StageId,
  type StageStatsQuery,
  type StageStatsResult,
  type StockSnapshotQuery,
  type StockSnapshotResult,
  type TimeWindow,
  type TreeDecisionResult,
  type UserScopeQuery,
} from "@marketpilot/contracts";
import type { FakeDataset } from "@marketpilot/simulator";

// 仿真底座的读端口实现（plan.md M4）：数据来自 FakeDataset，按大营销的查询语义过滤

// 发奖任务"卡住"的口径：创建超过 5 分钟仍未完成（与本体默认 T 一致）
const STUCK_MS = 5 * 60_000;

const inWindow = (at: string, w: TimeWindow) => at >= w.from && at < w.to;

// 去掉内部的 userId 字段，只返回端口 schema 里的字段
function strip<T extends { userId: string }>(rows: T[]): Omit<T, "userId">[] {
  return rows.map(({ userId: _u, ...rest }) => rest);
}

// 每个阶段的"异常"口径和"有记录"的用户集合
const STAGE_STATS: Record<StageId, { definition: string; compute: (d: FakeDataset, w: TimeWindow) => { all: Set<string>; bad: Set<string> } }> = {
  S1: {
    definition: "扣了次数却没有对应订单",
    compute: (d, w) => {
      const orders = new Set(d.orders.map((o) => o.orderId));
      const rows = d.deductions.filter((x) => inWindow(x.at, w));
      return { all: new Set(rows.map((r) => r.userId)), bad: new Set(rows.filter((r) => !r.orderId || !orders.has(r.orderId)).map((r) => r.userId)) };
    },
  },
  S2: {
    definition: "订单已使用却没有中奖记录",
    compute: (d, w) => {
      const awarded = new Set(d.awardRecords.map((r) => r.orderId));
      const rows = d.orders.filter((x) => inWindow(x.at, w));
      return { all: new Set(rows.map((r) => r.userId)), bad: new Set(rows.filter((r) => r.state === "USED" && !awarded.has(r.orderId)).map((r) => r.userId)) };
    },
  },
  S3: {
    definition: "被责任链接管（黑名单 / 风险名单）",
    compute: (d, w) => {
      const rows = d.chain.filter((x) => inWindow(x.at, w));
      return { all: new Set(rows.map((r) => r.userId)), bad: new Set(rows.filter((r) => r.takeover).map((r) => r.userId)) };
    },
  },
  S4: {
    definition: "走了兜底却没有可解释原因（非次数锁、非售罄）",
    compute: (d, w) => {
      const rows = d.tree.filter((x) => inWindow(x.at, w));
      return { all: new Set(rows.map((r) => r.userId)), bad: new Set(rows.filter((r) => r.outcome === "FALLBACK" && r.fallbackReason === null).map((r) => r.userId)) };
    },
  },
  S5: {
    definition: "因库存不足（售罄或 Redis 无库存）走了兜底",
    compute: (d, w) => {
      const rows = d.tree.filter((x) => inWindow(x.at, w));
      return { all: new Set(rows.map((r) => r.userId)), bad: new Set(rows.filter((r) => r.fallbackReason === "STOCK_EMPTY").map((r) => r.userId)) };
    },
  },
  S6: {
    definition: "中奖了却既没有发奖任务也没有待发放记录",
    compute: (d, w) => {
      const tasked = new Set(d.tasks.map((t) => t.orderId));
      const held = new Set(d.holds.map((h) => h.orderId));
      const rows = d.awardRecords.filter((x) => inWindow(x.at, w));
      return { all: new Set(rows.map((r) => r.userId)), bad: new Set(rows.filter((r) => !tasked.has(r.orderId) && !held.has(r.orderId)).map((r) => r.userId)) };
    },
  },
  S7: {
    definition: "发奖任务创建超过 5 分钟仍未完成",
    compute: (d, w) => {
      const now = Date.parse(d.dataAsOf);
      const rows = d.tasks.filter((x) => inWindow(x.createdAt, w));
      return {
        all: new Set(rows.map((r) => r.userId)),
        bad: new Set(rows.filter((r) => r.state !== "COMPLETED" && now - Date.parse(r.createdAt) > STUCK_MS).map((r) => r.userId)),
      };
    },
  },
  S8: {
    definition: "发奖任务已完成却没有入账",
    compute: (d, w) => {
      const booked = new Set(d.ledger.map((l) => l.orderId));
      const rows = d.tasks.filter((x) => inWindow(x.createdAt, w));
      return { all: new Set(rows.map((r) => r.userId)), bad: new Set(rows.filter((r) => r.state === "COMPLETED" && !booked.has(r.orderId)).map((r) => r.userId)) };
    },
  },
};

export class FakeReadPort implements MarketingReadPort {
  private readonly d: FakeDataset;
  constructor(dataset: FakeDataset) {
    this.d = dataset;
  }

  private checkActivity(activityId: string): void {
    if (activityId !== this.d.activity.activityId) throw new PortError("NOT_FOUND", `活动 ${activityId} 不存在`);
  }

  private userRows<T extends { userId: string; at: string }>(rows: T[], q: UserScopeQuery): Omit<T, "userId">[] {
    this.checkActivity(q.activityId);
    return strip(rows.filter((r) => r.userId === q.userId && inWindow(r.at, q.window)));
  }

  async getAccountQuota(q: UserScopeQuery): Promise<AccountQuotaResult> {
    this.checkActivity(q.activityId);
    const quota = this.d.quota[q.userId];
    if (!quota && !this.d.users.includes(q.userId)) throw new PortError("NOT_FOUND", `用户 ${q.userId} 没有参与活动 ${q.activityId}`);
    const base = quota ?? { totalRemaining: 30, monthRemaining: 30, dayRemaining: 3, dayLimit: 3 };
    return { dataAsOf: this.d.dataAsOf, ...base, deductions: this.userRows(this.d.deductions, q) };
  }

  async getRaffleOrder(q: UserScopeQuery): Promise<RaffleOrderResult> {
    return { dataAsOf: this.d.dataAsOf, orders: this.userRows(this.d.orders, q) };
  }

  async getChainDecision(q: UserScopeQuery): Promise<ChainDecisionResult> {
    return { dataAsOf: this.d.dataAsOf, decisions: this.userRows(this.d.chain, q) };
  }

  async getTreeDecision(q: UserScopeQuery): Promise<TreeDecisionResult> {
    return { dataAsOf: this.d.dataAsOf, decisions: this.userRows(this.d.tree, q) };
  }

  async getStockSnapshot(q: StockSnapshotQuery): Promise<StockSnapshotResult> {
    this.checkActivity(q.activityId);
    const awards = q.awardIds ? this.d.stock.filter((s) => q.awardIds!.includes(s.awardId)) : this.d.stock;
    return { dataAsOf: this.d.dataAsOf, awards };
  }

  async getAwardRecord(q: UserScopeQuery): Promise<AwardRecordResult> {
    return { dataAsOf: this.d.dataAsOf, records: this.userRows(this.d.awardRecords, q) };
  }

  async getAwardTask(q: UserScopeQuery): Promise<AwardTaskResult> {
    this.checkActivity(q.activityId);
    const tasks = strip(this.d.tasks.filter((t) => t.userId === q.userId && inWindow(t.createdAt, q.window)));
    return { dataAsOf: this.d.dataAsOf, tasks };
  }

  async getRewardLedger(q: UserScopeQuery): Promise<RewardLedgerResult> {
    return { dataAsOf: this.d.dataAsOf, entries: this.userRows(this.d.ledger, q) };
  }

  async getActivityConfig(q: ActivityQuery): Promise<ActivityConfigResult> {
    this.checkActivity(q.activityId);
    return { dataAsOf: this.d.dataAsOf, ...this.d.activity };
  }

  async getAssemblyStatus(q: ActivityQuery): Promise<AssemblyStatusResult> {
    this.checkActivity(q.activityId);
    return { dataAsOf: this.d.dataAsOf, activityId: q.activityId, ...this.d.assembly };
  }

  async getRiskListMembership(q: RiskListQuery): Promise<RiskListMembershipResult> {
    this.checkActivity(q.activityId);
    const r = this.d.riskList.find((x) => x.userId === q.userId);
    return r
      ? { dataAsOf: this.d.dataAsOf, listed: true, level: r.level, listedAt: r.listedAt, reason: r.reason }
      : { dataAsOf: this.d.dataAsOf, listed: false, level: null, listedAt: null, reason: null };
  }

  async getAwardHold(q: UserScopeQuery): Promise<AwardHoldResult> {
    this.checkActivity(q.activityId);
    return { dataAsOf: this.d.dataAsOf, holds: strip(this.d.holds.filter((h) => h.userId === q.userId && inWindow(h.createdAt, q.window))) };
  }

  async getStageStats(q: StageStatsQuery): Promise<StageStatsResult> {
    this.checkActivity(q.activityId);
    const def = STAGE_STATS[q.stage];
    const { all, bad } = def.compute(this.d, q.window);
    return { dataAsOf: this.d.dataAsOf, stage: q.stage, totalUsers: all.size, anomalousUsers: bad.size, anomalyDefinition: def.definition };
  }

  async getOpsEvents(q: ActivityWindowQuery): Promise<OpsEventsResult> {
    this.checkActivity(q.activityId);
    return { dataAsOf: this.d.dataAsOf, events: this.d.opsEvents.filter((e) => inWindow(e.at, q.window)) };
  }

  // 仿真器不模拟概率：场景没给出奖分布时返回空样本（检验会判样本不足）
  async getDrawDistribution(q: ActivityWindowQuery): Promise<DrawDistributionResult> {
    this.checkActivity(q.activityId);
    const d = this.d.drawDistribution ?? { sampled: 0, excluded: 0, cells: [] };
    return { dataAsOf: this.d.dataAsOf, activityId: q.activityId, ...d };
  }
}
