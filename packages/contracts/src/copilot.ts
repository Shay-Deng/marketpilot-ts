import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";
import { TreeNodeType } from "./read-port.js";

// 活动配置 Copilot 的契约（design.md §Agent① 活动配置 Copilot；plan-phase2.md M10）
// 模型只能填 CampaignSpec / StrategyDraft；校验结果、模拟结果由代码填

// 概率精度：底座 strategy_award.award_rate 是 decimal(6,4)，最小单位万分之一
export const RATE_SCALE = 10_000;
// 概率最多几位小数（和上面的列精度一致）
export const RATE_MAX_DECIMALS = 4;

// 底座的奖品编号是整数（award.award_id）
export const AwardId = z.number().int().positive();

// 单个奖品的成本区间，单位：分。固定成本时 min = max；随机积分这类奖品给一个区间
export const CostRangeFen = z
  .object({ minFen: z.number().int().min(0), maxFen: z.number().int().min(0) })
  .refine((c) => c.minFen <= c.maxFen, { message: "minFen 不能大于 maxFen" });
export type CostRangeFen = z.infer<typeof CostRangeFen>;

// ---------- 运营需求 ----------

// 运营想发的奖品（需求里提到的，可以不全）
export const SpecPrize = z.object({
  name: z.string().min(1).max(64),
  costFen: CostRangeFen,
  // 想发多少份；没说就由方案决定
  count: z.number().int().positive().optional(),
  highValue: z.boolean().default(false),
});

// 需求抽取的结果（design.md §流程 1）
export const CampaignSpec = z
  .object({
    name: z.string().min(1).max(64),
    // 预算，单位：分。是硬约束，按最坏成本卡
    budgetFen: z.number().int().positive(),
    beginAt: IsoDateTime,
    endAt: IsoDateTime,
    // 预计参与人数
    expectedParticipants: z.number().int().positive(),
    // 每人最多抽几次（决定兜底奖的最坏成本）
    maxDrawsPerUser: z.number().int().positive(),
    // 每人平均抽几次；没说时按最多次数的一半估
    avgDrawsPerUser: z.number().positive().optional(),
    // 非兜底奖品的目标中奖率
    targetWinRate: z.number().gt(0).max(1).optional(),
    prizes: z.array(SpecPrize).default([]),
    // 人群、玩法等不能结构化的要求，原样交给语义评审
    audienceNotes: z.array(z.string().max(200)).default([]),
  })
  .refine((s) => s.beginAt < s.endAt, { message: "beginAt 必须早于 endAt" });
export type CampaignSpec = z.infer<typeof CampaignSpec>;

// 缺了就必须反问的字段：不猜预算、不猜时间、不猜规模
export const REQUIRED_SPEC_FIELDS = [
  "budgetFen",
  "beginAt",
  "endAt",
  "expectedParticipants",
  "maxDrawsPerUser",
] as const;

// ---------- 策略配置草案 ----------

// 规则树节点。每棵树里每种节点最多一个（底座按 rule_key 连线）
export const DraftTreeNode = z.object({
  key: TreeNodeType,
  // RULE_LOCK：当天抽奖次数达到多少才放行
  lockCount: z.number().int().min(0).optional(),
  // RULE_LUCK_AWARD：兜底发哪个奖品；随机积分类奖品可以给积分范围
  fallback: z
    .object({
      awardId: AwardId,
      creditMin: z.number().int().min(0).optional(),
      creditMax: z.number().int().min(0).optional(),
    })
    .optional(),
});
export type DraftTreeNode = z.infer<typeof DraftTreeNode>;

export const DraftTreeEdge = z.object({
  from: TreeNodeType,
  to: TreeNodeType,
  // 节点返回 ALLOW（放行）或 TAKE_OVER（接管）时走这条线
  when: z.enum(["ALLOW", "TAKE_OVER"]),
});
export type DraftTreeEdge = z.infer<typeof DraftTreeEdge>;

// 底座 rule_tree.tree_id 是 varchar(32)，而且全局唯一；写入时会加上 "s{策略号}_" 前缀，所以草案里最多 20 个字符
export const DraftTreeId = z.string().regex(/^[A-Za-z0-9_]{1,20}$/);

export const DraftTree = z.object({
  treeId: DraftTreeId,
  root: TreeNodeType,
  nodes: z.array(DraftTreeNode).min(1),
  edges: z.array(DraftTreeEdge),
});
export type DraftTree = z.infer<typeof DraftTree>;

export const DraftAward = z.object({
  awardId: AwardId,
  title: z.string().min(1).max(128),
  subtitle: z.string().max(128).optional(),
  // 库存份数
  stock: z.number().int().min(0),
  // 中奖概率，最多 4 位小数
  rate: z.number().gt(0).max(1),
  // 抽中后走哪棵规则树
  treeId: DraftTreeId,
  costFen: CostRangeFen,
  highValue: z.boolean().default(false),
});
export type DraftAward = z.infer<typeof DraftAward>;

// 抽奖次数商品：用积分买一包次数
export const DraftSku = z.object({
  // 买一次给几次抽奖机会
  draws: z.number().int().positive(),
  priceCredits: z.number().min(0),
  // 这个商品总共能卖几份
  stock: z.number().int().positive(),
});
export type DraftSku = z.infer<typeof DraftSku>;

// 权重档位：用户累计抽奖次数正好等于 threshold 的那一次，只在 awardIds 里抽（底座 AnalyticalEqual）
export const WeightTier = z.object({
  threshold: z.number().int().positive(),
  awardIds: z.array(AwardId).min(1),
});
export type WeightTier = z.infer<typeof WeightTier>;

export const StrategyDraft = z.object({
  name: z.string().min(1).max(64),
  description: z.string().min(1).max(128),
  beginAt: IsoDateTime,
  endAt: IsoDateTime,
  skus: z.array(DraftSku).min(1).max(10),
  awards: z.array(DraftAward).min(1).max(30),
  trees: z.array(DraftTree).min(1).max(10),
  weightTiers: z.array(WeightTier).default([]),
  // 黑名单：命中的用户只拿到这个奖品。风险名单也写在这里（plan-phase2.md D5）
  blacklist: z.object({ awardId: AwardId, userIds: z.array(Id) }).nullable(),
});
export type StrategyDraft = z.infer<typeof StrategyDraft>;

// ---------- 奖品目录（底座 award 表，Copilot 只能从里面选） ----------

export const AwardCatalogEntry = z.object({
  awardId: AwardId,
  // 底座按它找发奖实现
  awardKey: z.string().min(1),
  config: z.string(),
  desc: z.string(),
  // 底座里有没有这类奖品的发放实现；没有的话抽中了也发不出去
  deliverable: z.boolean(),
  // 随机积分类奖品：兜底时可以给积分范围
  randomCredit: z.boolean(),
});
export type AwardCatalogEntry = z.infer<typeof AwardCatalogEntry>;

// ---------- 校验结果 ----------

// V1–V7 是确定性校验，S1 是语义评审（只提示，不阻断）
export const ValidationRule = z.enum(["V1", "V2", "V3", "V4", "V5", "V6", "V7", "S1"]);
export type ValidationRule = z.infer<typeof ValidationRule>;

export const ValidationIssue = z.object({
  rule: ValidationRule,
  // 稳定的错误码，收敛保护靠它判断"同一条报错连续出现"
  code: z.string().min(1),
  severity: z.enum(["ERROR", "WARN"]),
  // 出错位置，如 awards[2].rate
  path: z.string(),
  message: z.string().min(1),
});
export type ValidationIssue = z.infer<typeof ValidationIssue>;

export const ValidationReport = z.object({
  // 没有 ERROR 才算通过；WARN 写进审批卡
  ok: z.boolean(),
  issues: z.array(ValidationIssue),
});
export type ValidationReport = z.infer<typeof ValidationReport>;

// ---------- 成本模拟结果 ----------

export const SimulationReport = z.object({
  // 第一段：逐次模拟的抽奖次数（含规则树），用来得到每个奖品的实际中奖率
  simulatedDraws: z.number().int().positive(),
  // 第二段：按预计总抽奖次数重复抽样活动总成本
  totalDraws: z.number().int().positive(),
  replicates: z.number().int().positive(),
  seed: z.number().int(),
  awards: z.array(
    z.object({
      awardId: AwardId,
      // 配置的概率
      configuredRate: z.number(),
      // 装配后查找表里的实际概率（格子数 / 总格子数）
      tableRate: z.number(),
      // 每次抽奖最终拿到这个奖品的比例（经过权重档位、次数锁、兜底，库存充足时）
      finalRate: z.number(),
      // 预计发出多少份（库存封顶后，所有重复抽样的平均）
      expectedIssued: z.number(),
      // 库存被抽完的概率
      stockOutProbability: z.number().min(0).max(1),
    }),
  ),
  // 非兜底奖品的中奖率
  nonFallbackWinRate: z.number(),
  costFen: z.object({
    expected: z.number(),
    p50: z.number(),
    p95: z.number(),
    max: z.number(),
    // 最坏成本：每份库存都按最高成本发出，兜底按每次抽奖都拿到算
    worstCase: z.number(),
  }),
  budgetFen: z.number().int().positive(),
});
export type SimulationReport = z.infer<typeof SimulationReport>;

// ---------- Copilot 的写命令（经命令网关，必须审批） ----------
// 网关的 payload 是"字段名 → 字符串"的平铺对象，审批票据按它的规范化 JSON 算哈希（和补发共用一套验票逻辑）。
// 配置行这类嵌套数据先规范化成一个 JSON 字符串放进去

export const COPILOT_COMMAND_TYPES = ["SUBMIT_STRATEGY_CONFIG", "ADD_STOCK", "EXTEND_END", "ROLLBACK_STRATEGY_CONFIG"] as const;
export const CopilotCommandType = z.enum(COPILOT_COMMAND_TYPES);
export type CopilotCommandType = z.infer<typeof CopilotCommandType>;

// 新建活动时 expectedConfigHash 填这个；已有活动填当前配置的内容哈希（plan-phase2.md D3）
export const NEW_CONFIG_HASH = "NEW";

const DigitString = z.string().regex(/^\d+$/);
const ConfigHash = z.string().regex(/^(NEW|[0-9a-f]{64})$/);

// 新建活动：rows 是底座配置行（规范化 JSON），extras 是底座表里没有的奖品信息（成本、是否高价值）
export const SubmitStrategyConfigPayload = z.object({
  rows: z.string().min(2),
  extras: z.string().min(2),
  expectedConfigHash: z.literal(NEW_CONFIG_HASH),
});
export type SubmitStrategyConfigPayload = z.infer<typeof SubmitStrategyConfigPayload>;

// 补库存：运行中的活动允许（design.md §运行中活动的变更分级）
export const AddStockPayload = z.object({ activityId: DigitString, awardId: DigitString, add: DigitString, expectedConfigHash: ConfigHash });
export type AddStockPayload = z.infer<typeof AddStockPayload>;

// 延长结束时间：运行中的活动允许；newEndAt 是底座的上海时间 yyyy-MM-dd HH:mm:ss
export const ExtendEndPayload = z.object({
  activityId: DigitString,
  newEndAt: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
  expectedConfigHash: ConfigHash,
});
export type ExtendEndPayload = z.infer<typeof ExtendEndPayload>;

// 下线 Copilot 建的活动（回滚）：状态改成 close，配置行保留
export const RollbackPayload = z.object({ activityId: DigitString, expectedConfigHash: ConfigHash });
export type RollbackPayload = z.infer<typeof RollbackPayload>;

// ---------- 底座侧的活动配置（经 CopilotConfigPort 读取） ----------

// 装配后的查找表：每个奖品占几格（回读核对）
export const AssemblySnapshot = z.object({
  strategyId: z.number().int(),
  total: z.number().int(),
  algorithm: z.enum(["O1", "OLOGN"]),
  cells: z.record(z.string(), z.number().int()),
});
export type AssemblySnapshot = z.infer<typeof AssemblySnapshot>;

export const ManagedActivity = z.object({
  activityId: z.number().int(),
  strategyId: z.number().int(),
  state: z.string(),
  configHash: z.string(),
  drift: z.string().nullable(),
  createdBy: z.string(),
  runId: z.string(),
  createdAt: z.string(),
});
export type ManagedActivity = z.infer<typeof ManagedActivity>;

// 一个已有活动的当前配置（换算成草案）
export interface ActivityConfigView {
  activityId: number;
  strategyId: number;
  draft: StrategyDraft;
  configHash: string;
  // 是否 Copilot 建的；不是的话 Copilot 不能改
  managed: boolean;
  state: string;
  // 现在是否在活动时间内
  running: boolean;
}

// 准备好的写命令：payload 就是要发给网关、审批票据要绑定的那一份
export interface PreparedCommand {
  type: CopilotCommandType;
  payload: Record<string, string>;
  summary: string;
  activityId: number;
  // 新建活动时：TS 按底座算法算出的查找表，提交后和底座回读的比对
  expectedAssembly?: { total: number; cells: Record<string, number> };
  // 改前 / 改后（审批卡展示）
  diff: string[];
}

// Copilot 读写底座配置的端口：Agent 只依赖这个接口，实现在 adapter-big-market（真实底座）和内存版（测试、评测）
export interface CopilotConfigPort {
  catalog(): Promise<AwardCatalogEntry[]>;
  // 成本模拟（design.md §流程 5：大营销抽奖语义在适配层实现）
  simulate(draft: StrategyDraft, behavior: { participants: number; maxDrawsPerUser: number; avgDrawsPerUser?: number; budgetFen: number }): Promise<SimulationReport>;
  activity(activityId: number): Promise<ActivityConfigView | null>;
  prepareSubmit(draft: StrategyDraft): Promise<PreparedCommand>;
  prepareAddStock(view: ActivityConfigView, awardId: number, add: number): Promise<PreparedCommand>;
  prepareExtendEnd(view: ActivityConfigView, newEndAt: string): Promise<PreparedCommand>;
  assembly(strategyId: number): Promise<AssemblySnapshot | null>;
}

// ---------- Copilot run ----------

export const CopilotRunInput = z.object({
  // 运营的原话
  request: z.string().min(1).max(2000),
});
export type CopilotRunInput = z.infer<typeof CopilotRunInput>;

// 需求抽取的结果（模型填）：意图 + 新建活动的需求 / 已有活动的改动
export const COPILOT_INTENTS = ["CREATE", "ADD_STOCK", "EXTEND_END", "MODIFY_RUNNING", "UNSUPPORTED"] as const;
export const CopilotIntent = z.enum(COPILOT_INTENTS);
export type CopilotIntent = z.infer<typeof CopilotIntent>;

// 审批卡（design.md §流程 7）：展示 diff + 校验报告 + 模拟结果
export const CopilotApprovalCard = z.object({
  commandType: CopilotCommandType,
  summary: z.string(),
  idempotencyKey: z.string(),
  payload: z.record(z.string(), z.string()),
  diff: z.array(z.string()),
  warnings: z.array(ValidationIssue),
  simulation: SimulationReport.nullable(),
  dryRun: z.object({ status: z.string(), message: z.string() }),
});
export type CopilotApprovalCard = z.infer<typeof CopilotApprovalCard>;

// 图停下来等人：反问（缺关键字段，最多 2 轮）或审批
export const CopilotInterrupt = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("QUESTION"), round: z.number().int(), missing: z.array(z.string()), questions: z.array(z.string()) }),
  z.object({ kind: z.literal("APPROVAL"), card: CopilotApprovalCard }),
]);
export type CopilotInterrupt = z.infer<typeof CopilotInterrupt>;

// 人给的回复：回答反问，或审批决定（票据由 gateway 签发，绑定审批卡里的 payload）
export const CopilotResume = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ANSWER"), text: z.string().min(1).max(1000) }),
  z.object({
    kind: z.literal("DECISION"),
    decision: z.enum(["APPROVE", "REJECT", "REVISE"]),
    approver: z.string().min(1).max(32),
    ticket: z.string().min(1).optional(),
    // 驳回原因，或者"改参数"的修改意见
    feedback: z.string().max(500).optional(),
  }),
]);
export type CopilotResume = z.infer<typeof CopilotResume>;

export const COPILOT_OUTCOMES = ["APPLIED", "NEEDS_HUMAN", "REJECTED", "REFUSED", "FAILED"] as const;
export const CopilotOutcome = z.enum(COPILOT_OUTCOMES);
export type CopilotOutcome = z.infer<typeof CopilotOutcome>;

export const CopilotResult = z.object({
  outcome: CopilotOutcome,
  // 给运营看的一句话
  message: z.string(),
  intent: CopilotIntent.nullable(),
  spec: CampaignSpec.nullable(),
  draft: StrategyDraft.nullable(),
  validation: ValidationReport.nullable(),
  simulation: SimulationReport.nullable(),
  rounds: z.number().int(),
  command: z
    .object({ type: CopilotCommandType, status: z.string(), message: z.string(), activityId: z.number().int().nullable() })
    .nullable(),
  // 提交后回读：查找表和 TS 预期是否一致（design.md §流程 8：只有网关成功且回读一致才算已生效）
  readback: z.object({ consistent: z.boolean(), diffs: z.array(z.string()) }).nullable(),
});
export type CopilotResult = z.infer<typeof CopilotResult>;
