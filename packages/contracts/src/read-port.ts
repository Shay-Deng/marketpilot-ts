import { z } from "zod";
import { Id, IsoDateTime, TimeWindow } from "./common.js";
import { StageId } from "./stage.js";

// 只读端口（design.md §底座接入 读写分离、§链路本体；plan.md §3 #9）
// 每个方法的出参都带 dataAsOf：数据截至时间，算子判断"超过 T 分钟"时以它为当前时刻

// ---------- 通用入参 ----------

// 按用户 + 活动 + 时间窗查询（S1、S2、S3、S4、S6、S7、S8 共用）
export const UserScopeQuery = z.object({
  userId: Id,
  activityId: Id,
  window: TimeWindow,
});
export type UserScopeQuery = z.infer<typeof UserScopeQuery>;

// 按活动查询
export const ActivityQuery = z.object({ activityId: Id });
export type ActivityQuery = z.infer<typeof ActivityQuery>;

// 按活动 + 时间窗查询
export const ActivityWindowQuery = z.object({ activityId: Id, window: TimeWindow });
export type ActivityWindowQuery = z.infer<typeof ActivityWindowQuery>;

// ---------- S1 活动账户扣减 ----------

export const QuotaDeduction = z.object({
  deductId: Id,
  at: IsoDateTime,
  // 这次扣减对应的抽奖订单；扣了次数却没有订单时为 null（S1 不变量被打破）
  orderId: Id.nullable(),
  dayRemainingAfter: z.number().int().min(0),
});
export type QuotaDeduction = z.infer<typeof QuotaDeduction>;

export const AccountQuotaResult = z.object({
  dataAsOf: IsoDateTime,
  totalRemaining: z.number().int().min(0),
  monthRemaining: z.number().int().min(0),
  dayRemaining: z.number().int().min(0),
  // 当日次数上限，用于解释"次数用尽"
  dayLimit: z.number().int().min(0),
  deductions: z.array(QuotaDeduction),
});
export type AccountQuotaResult = z.infer<typeof AccountQuotaResult>;

// ---------- S2 抽奖订单 ----------

export const RaffleOrder = z.object({
  orderId: Id,
  at: IsoDateTime,
  // CREATE：已下单未抽；USED：已经用于抽奖
  state: z.enum(["CREATE", "USED"]),
  strategyId: Id,
});
export type RaffleOrder = z.infer<typeof RaffleOrder>;

export const RaffleOrderResult = z.object({
  dataAsOf: IsoDateTime,
  orders: z.array(RaffleOrder),
});
export type RaffleOrderResult = z.infer<typeof RaffleOrderResult>;

// ---------- S3 责任链 ----------

export const CHAIN_NODES = ["BLACKLIST", "RISK_LIST", "WEIGHT", "DEFAULT"] as const;
export const ChainNode = z.enum(CHAIN_NODES);
export type ChainNode = z.infer<typeof ChainNode>;

export const ChainDecision = z.object({
  orderId: Id,
  at: IsoDateTime,
  node: ChainNode,
  // 是否被责任链接管（黑名单、风险名单接管时直接给兜底奖品，不进规则树）
  takeover: z.boolean(),
  // 接管时直接给出的奖品；不接管时为 null，由规则树决定
  awardId: Id.nullable(),
});
export type ChainDecision = z.infer<typeof ChainDecision>;

export const ChainDecisionResult = z.object({
  dataAsOf: IsoDateTime,
  decisions: z.array(ChainDecision),
});
export type ChainDecisionResult = z.infer<typeof ChainDecisionResult>;

// ---------- S4 规则树 ----------

export const FALLBACK_REASONS = ["QUOTA_LOCK", "STOCK_EMPTY"] as const;
export const FallbackReason = z.enum(FALLBACK_REASONS);
export type FallbackReason = z.infer<typeof FallbackReason>;

export const TreeDecision = z.object({
  orderId: Id,
  at: IsoDateTime,
  // 依次经过的规则树节点 id
  path: z.array(Id),
  // AWARD：抽中正常奖品；FALLBACK：走了兜底奖品
  outcome: z.enum(["AWARD", "FALLBACK"]),
  // 走兜底的原因：次数锁 / 库存不足；为 null 表示没有可解释原因（S4 不变量被打破）
  fallbackReason: FallbackReason.nullable(),
  // 这次是否已经扣减了库存
  stockDeducted: z.boolean(),
  // 按概率抽中的候选奖品（库存检查针对它）
  candidateAwardId: Id,
  // 最终发出的奖品：正常为候选奖品，走兜底时为兜底奖品
  awardId: Id,
});
export type TreeDecision = z.infer<typeof TreeDecision>;

export const TreeDecisionResult = z.object({
  dataAsOf: IsoDateTime,
  decisions: z.array(TreeDecision),
});
export type TreeDecisionResult = z.infer<typeof TreeDecisionResult>;

// ---------- S5 库存 ----------

export const StockSnapshotQuery = z.object({
  activityId: Id,
  // 只查这些奖品；不传查活动下全部奖品
  awardIds: z.array(Id).optional(),
});
export type StockSnapshotQuery = z.infer<typeof StockSnapshotQuery>;

export const SlotLock = z.object({
  slotKey: Id,
  at: IsoDateTime,
  // 库存位锁对应的订单；没有对应已提交订单时为 null（残留锁）
  orderId: Id.nullable(),
});
export type SlotLock = z.infer<typeof SlotLock>;

export const AwardStock = z.object({
  awardId: Id,
  initialStock: z.number().int().min(0),
  // Redis 剩余库存；Redis 里没有这个 key（活动未装配）时为 null
  redisRemaining: z.number().int().nullable(),
  dbRemaining: z.number().int().min(0),
  // 抽奖扣减流水条数
  deductLogCount: z.number().int().min(0),
  // 最近一次扣减时间，用于判断是否还在延迟写回窗口内
  lastDeductAt: IsoDateTime.nullable(),
  slotLocks: z.array(SlotLock),
});
export type AwardStock = z.infer<typeof AwardStock>;

export const StockSnapshotResult = z.object({
  dataAsOf: IsoDateTime,
  awards: z.array(AwardStock),
});
export type StockSnapshotResult = z.infer<typeof StockSnapshotResult>;

// ---------- S6 中奖记录 ----------

export const AwardRecord = z.object({
  orderId: Id,
  awardId: Id,
  at: IsoDateTime,
  state: z.enum(["CREATE", "COMPLETED"]),
  // 是否兜底奖品
  isFallback: z.boolean(),
});
export type AwardRecord = z.infer<typeof AwardRecord>;

export const AwardRecordResult = z.object({
  dataAsOf: IsoDateTime,
  records: z.array(AwardRecord),
});
export type AwardRecordResult = z.infer<typeof AwardRecordResult>;

// ---------- S7 发奖任务 ----------

export const AwardTask = z.object({
  taskId: Id,
  orderId: Id,
  awardId: Id,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  state: z.enum(["CREATE", "COMPLETED", "FAIL"]),
  retryCount: z.number().int().min(0),
});
export type AwardTask = z.infer<typeof AwardTask>;

export const AwardTaskResult = z.object({
  dataAsOf: IsoDateTime,
  tasks: z.array(AwardTask),
});
export type AwardTaskResult = z.infer<typeof AwardTaskResult>;

// ---------- S8 发奖结果 ----------

export const LedgerEntry = z.object({
  ledgerId: Id,
  orderId: Id,
  awardId: Id,
  at: IsoDateTime,
  // 入账金额；底座不逐笔记录金额时不给（例如大营销的随机积分只直接加到账户余额上），不能拿 0 冒充
  amount: z.number().optional(),
});
export type LedgerEntry = z.infer<typeof LedgerEntry>;

export const RewardLedgerResult = z.object({
  dataAsOf: IsoDateTime,
  entries: z.array(LedgerEntry),
});
export type RewardLedgerResult = z.infer<typeof RewardLedgerResult>;

// ---------- 补充方法（plan.md §3 #9） ----------

// 规则树节点类型：次数锁、库存、兜底
export const TreeNodeType = z.enum(["RULE_LOCK", "RULE_STOCK", "RULE_LUCK_AWARD"]);
export const TreeEdge = z.object({
  from: Id,
  to: Id,
  // ALLOW：放行到下一个节点；TAKE_OVER：本节点接管
  when: z.enum(["ALLOW", "TAKE_OVER"]),
});

export const ActivityConfigResult = z.object({
  dataAsOf: IsoDateTime,
  activityId: Id,
  strategyId: Id,
  state: z.enum(["CREATE", "OPEN", "CLOSED"]),
  openAt: IsoDateTime,
  // 次数锁阈值：抽奖次数达到它之前，锁定奖品走兜底
  lockThreshold: z.number().int().min(0),
  ruleTree: z.object({
    root: Id,
    nodes: z.array(z.object({ id: Id, type: TreeNodeType })),
    edges: z.array(TreeEdge),
  }),
  awards: z.array(
    z.object({ awardId: Id, name: z.string(), highValue: z.boolean(), isFallback: z.boolean() }),
  ),
  // 配置变更记录，用于 L4 证据（变更早于断点）
  changes: z.array(z.object({ changeId: Id, at: IsoDateTime, summary: z.string() })),
});
export type ActivityConfigResult = z.infer<typeof ActivityConfigResult>;

export const AssemblyStatusResult = z.object({
  dataAsOf: IsoDateTime,
  activityId: Id,
  assembled: z.boolean(),
  assembledAt: IsoDateTime.nullable(),
});
export type AssemblyStatusResult = z.infer<typeof AssemblyStatusResult>;

export const RiskListQuery = z.object({ userId: Id, activityId: Id });
export type RiskListQuery = z.infer<typeof RiskListQuery>;

export const RiskListMembershipResult = z.object({
  dataAsOf: IsoDateTime,
  listed: z.boolean(),
  level: z.enum(["LOW", "MEDIUM", "MEDIUM_HIGH", "HIGH"]).nullable(),
  listedAt: IsoDateTime.nullable(),
  reason: z.string().nullable(),
});
export type RiskListMembershipResult = z.infer<typeof RiskListMembershipResult>;

export const AwardHold = z.object({
  orderId: Id,
  awardId: Id,
  status: z.enum(["PENDING", "REVIEW", "RELEASED", "REJECTED"]),
  createdAt: IsoDateTime,
  // 计划放行时间（复核时限）
  releaseAt: IsoDateTime,
});
export type AwardHold = z.infer<typeof AwardHold>;

export const AwardHoldResult = z.object({
  dataAsOf: IsoDateTime,
  holds: z.array(AwardHold),
});
export type AwardHoldResult = z.infer<typeof AwardHoldResult>;

export const StageStatsQuery = z.object({ activityId: Id, stage: StageId, window: TimeWindow });
export type StageStatsQuery = z.infer<typeof StageStatsQuery>;

// 同时段同阶段聚合：分母是这个阶段有记录的用户数，分子是出现异常的用户数
export const StageStatsResult = z.object({
  dataAsOf: IsoDateTime,
  stage: StageId,
  totalUsers: z.number().int().min(0),
  anomalousUsers: z.number().int().min(0),
  // 这个阶段"异常"的口径，由适配器固定，模型不能改
  anomalyDefinition: z.string(),
});
export type StageStatsResult = z.infer<typeof StageStatsResult>;

export const OPS_EVENT_TYPES = [
  "CONSUMER_OFFLINE",
  "CONSUMER_ONLINE",
  "REDIS_STOCK_MANUAL_EDIT",
  "CONFIG_CHANGE",
  "ACTIVITY_OPENED",
  "ACTIVITY_ASSEMBLED",
  "DEPLOY",
] as const;
export const OpsEventType = z.enum(OPS_EVENT_TYPES);
export type OpsEventType = z.infer<typeof OpsEventType>;

export const OpsEvent = z.object({
  eventId: Id,
  at: IsoDateTime,
  type: OpsEventType,
  // 作用对象，如消费者组名、奖品 id、活动 id
  target: z.string(),
  detail: z.string(),
});
export type OpsEvent = z.infer<typeof OpsEvent>;

export const OpsEventsResult = z.object({
  dataAsOf: IsoDateTime,
  events: z.array(OpsEvent),
});
export type OpsEventsResult = z.infer<typeof OpsEventsResult>;

// 活动维度的出奖分布（design §工作流③ 概率类投诉）：和配置概率比对，判断概率表有没有出问题
//   只统计责任链走默认抽奖（没被黑名单、权重接管）的抽奖，按规则树接管前按概率抽中的奖品计数；
//   次数锁、库存不足走兜底是规则树的正常行为，不算概率偏离
export const DrawDistributionCell = z.object({
  awardId: Id,
  // 配置概率（底座 strategy_award.award_rate）；之和不必是 1，按比例归一
  configuredRate: z.number().min(0),
  drawn: z.number().int().min(0),
});
export type DrawDistributionCell = z.infer<typeof DrawDistributionCell>;

export const DrawDistributionResult = z.object({
  dataAsOf: IsoDateTime,
  activityId: Id,
  // 参与统计的抽奖次数
  sampled: z.number().int().min(0),
  // 时间窗里被责任链接管、不参与统计的抽奖次数
  excluded: z.number().int().min(0),
  cells: z.array(DrawDistributionCell),
});
export type DrawDistributionResult = z.infer<typeof DrawDistributionResult>;

// ---------- 端口接口 ----------

// Agent 只依赖这个接口；具体实现由 adapter-fake / adapter-big-market 提供，在 apps/worker 注入
export interface MarketingReadPort {
  // S1–S8 取证方法
  getAccountQuota(q: UserScopeQuery): Promise<AccountQuotaResult>;
  getRaffleOrder(q: UserScopeQuery): Promise<RaffleOrderResult>;
  getChainDecision(q: UserScopeQuery): Promise<ChainDecisionResult>;
  getTreeDecision(q: UserScopeQuery): Promise<TreeDecisionResult>;
  getStockSnapshot(q: StockSnapshotQuery): Promise<StockSnapshotResult>;
  getAwardRecord(q: UserScopeQuery): Promise<AwardRecordResult>;
  getAwardTask(q: UserScopeQuery): Promise<AwardTaskResult>;
  getRewardLedger(q: UserScopeQuery): Promise<RewardLedgerResult>;
  // 补充方法
  getActivityConfig(q: ActivityQuery): Promise<ActivityConfigResult>;
  getAssemblyStatus(q: ActivityQuery): Promise<AssemblyStatusResult>;
  getRiskListMembership(q: RiskListQuery): Promise<RiskListMembershipResult>;
  getAwardHold(q: UserScopeQuery): Promise<AwardHoldResult>;
  getStageStats(q: StageStatsQuery): Promise<StageStatsResult>;
  getOpsEvents(q: ActivityWindowQuery): Promise<OpsEventsResult>;
  getDrawDistribution(q: ActivityWindowQuery): Promise<DrawDistributionResult>;
}

// 读端口方法的入参 / 出参 schema 表，harness 注册工具时按它做校验；工具名为 `${方法名}@v1`
export const READ_PORT_SCHEMAS = {
  getAccountQuota: { input: UserScopeQuery, output: AccountQuotaResult, stage: "S1" },
  getRaffleOrder: { input: UserScopeQuery, output: RaffleOrderResult, stage: "S2" },
  getChainDecision: { input: UserScopeQuery, output: ChainDecisionResult, stage: "S3" },
  getTreeDecision: { input: UserScopeQuery, output: TreeDecisionResult, stage: "S4" },
  getStockSnapshot: { input: StockSnapshotQuery, output: StockSnapshotResult, stage: "S5" },
  getAwardRecord: { input: UserScopeQuery, output: AwardRecordResult, stage: "S6" },
  getAwardTask: { input: UserScopeQuery, output: AwardTaskResult, stage: "S7" },
  getRewardLedger: { input: UserScopeQuery, output: RewardLedgerResult, stage: "S8" },
  getActivityConfig: { input: ActivityQuery, output: ActivityConfigResult, stage: null },
  getAssemblyStatus: { input: ActivityQuery, output: AssemblyStatusResult, stage: "S5" },
  getRiskListMembership: { input: RiskListQuery, output: RiskListMembershipResult, stage: "S3" },
  getAwardHold: { input: UserScopeQuery, output: AwardHoldResult, stage: "S6" },
  getStageStats: { input: StageStatsQuery, output: StageStatsResult, stage: null },
  getOpsEvents: { input: ActivityWindowQuery, output: OpsEventsResult, stage: null },
  getDrawDistribution: { input: ActivityWindowQuery, output: DrawDistributionResult, stage: null },
} as const satisfies Record<
  keyof MarketingReadPort,
  { input: z.ZodType; output: z.ZodType; stage: StageId | null }
>;

export type ReadPortMethod = keyof MarketingReadPort;
export const READ_PORT_METHODS = Object.keys(READ_PORT_SCHEMAS) as ReadPortMethod[];

// 读端口实现抛出的错误：harness 按 code 映射成工具错误码。
// 其他任何异常一律当作 TRANSIENT（瞬时错误）。
export type PortErrorCode = "NOT_FOUND" | "TRANSIENT" | "INVALID_ARGS" | "PERMISSION_DENIED";

export class PortError extends Error {
  override name = "PortError";
  readonly code: PortErrorCode;
  constructor(code: PortErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
