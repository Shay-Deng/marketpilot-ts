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

export const COPILOT_COMMAND_TYPES = ["SUBMIT_STRATEGY_CONFIG", "ADD_STOCK", "EXTEND_END"] as const;
export const CopilotCommandType = z.enum(COPILOT_COMMAND_TYPES);

// 提交一份完整配置：activityId 为空表示新建活动
export const SubmitStrategyConfigPayload = z.object({
  activityId: Id.nullable(),
  draft: StrategyDraft,
});
export type SubmitStrategyConfigPayload = z.infer<typeof SubmitStrategyConfigPayload>;

// 补库存：运行中的活动允许（design.md §运行中活动的变更分级）
export const AddStockPayload = z.object({
  activityId: Id,
  awardId: AwardId,
  add: z.number().int().positive(),
});
export type AddStockPayload = z.infer<typeof AddStockPayload>;

// 延长结束时间：运行中的活动允许
export const ExtendEndPayload = z.object({ activityId: Id, newEndAt: IsoDateTime });
export type ExtendEndPayload = z.infer<typeof ExtendEndPayload>;
