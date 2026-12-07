import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";
import { EvidenceId } from "./evidence.js";

// 风控研判（design.md §活动风险 事中 4–5、RiskBrief、输出校验、紧急程度、研判 Agent 的内部流程；plan-phase2.md M16）
// 研判报告和 RcaReport 同一套思路：结论必须能指回证据；批次、置信度、紧急程度、处置名单都由代码填，模型只填结论、引用和没查清的问题

// 五种结论：团伙换号 / 正常拉新 / 地推刷量 / 配置漏洞 / 查不实
export const RiskVerdict = z.enum(["GANG_REENTRY", "ACQUISITION_NORMAL", "ACQUISITION_FRAUD", "CONFIG_LOOPHOLE", "INCONCLUSIVE"]);
export type RiskVerdict = z.infer<typeof RiskVerdict>;

// 证据类型：用来数独立证据有几类。设计给了前 7 类；NETWORK（共用 IP 段）单列出来，"不能全是网络类"才能由代码判；
// PROFILE（中台画像的标签分布、策略版本）和 CONFIG（窗口内的配置变更）是研判要看、但不属于前 7 类的证据
export const RiskEvidenceType = z.enum(["REGISTRATION", "DEVICE", "GANG_LINK", "TIMING", "TEXT", "ACQUISITION", "WIN_RATE", "NETWORK", "PROFILE", "CONFIG"]);
export type RiskEvidenceType = z.infer<typeof RiskEvidenceType>;

// 证据的指向由代码按阈值判定：SUSPICIOUS 支持作弊，BENIGN 支持正常，NEUTRAL 说明不了问题
export const RiskDirection = z.enum(["SUSPICIOUS", "BENIGN", "NEUTRAL"]);
export type RiskDirection = z.infer<typeof RiskDirection>;

// 建议动作：全部进审批卡
export const RiskActionType = z.enum(["ADD_TO_RISK_LIST", "ADJUST_POLICY", "LINK_RCA", "HOLD_FOR_REVIEW"]);
export type RiskActionType = z.infer<typeof RiskActionType>;

export const RiskConfidence = z.enum(["high", "medium", "low"]);
export type RiskConfidence = z.infer<typeof RiskConfidence>;

export const RiskUrgency = z.enum(["P0", "P1", "P2"]);
export type RiskUrgency = z.infer<typeof RiskUrgency>;

export const RiskWindow = z.object({ from: IsoDateTime, to: IsoDateTime });
export type RiskWindow = z.infer<typeof RiskWindow>;

// 唤醒研判的触发：流水线的活动信号告警，或员工在风控台手动发起（带时间窗）
export const RiskTrigger = z.object({
  kind: z.enum(["SIGNAL", "MANUAL"]),
  // 信号编码（RISK_DRAW_SHARE / RISK_STOCK_TAKE / RISK_HIGH_WIN_RATE），手动发起时为空
  code: z.string().max(40).optional(),
  awardId: z.number().int().optional(),
  value: z.number().optional(),
  threshold: z.number().optional(),
  // 取批次的时间窗
  window: RiskWindow,
  note: z.string().max(300),
});
export type RiskTrigger = z.infer<typeof RiskTrigger>;

export const RiskRunInput = z.object({
  activityId: Id,
  trigger: RiskTrigger,
});
export type RiskRunInput = z.infer<typeof RiskRunInput>;

// 报告里引用的一条证据
export const RiskEvidenceRef = z.object({
  evidenceId: EvidenceId,
  type: RiskEvidenceType,
  direction: RiskDirection,
  summary: z.string().min(1).max(400),
});
export type RiskEvidenceRef = z.infer<typeof RiskEvidenceRef>;

// 一张审批卡：名单由代码按群体证据选，模型不能填
export const RiskAction = z.object({
  actionId: Id,
  type: RiskActionType,
  needsApproval: z.literal(true),
  summary: z.string().min(1).max(300),
  // ADD_TO_RISK_LIST 的账号；LINK_RCA 时是代表用户（1 个）
  members: z.array(Id).max(500),
  // 每个账号为什么入选（代码写的群体证据）
  memberReasons: z.record(z.string(), z.string().max(120)).default({}),
  // 和拉新计划有交集时要计划负责人会签：需要 2 个不同的审批人
  requiredApprovals: z.union([z.literal(1), z.literal(2)]),
  coSigner: z.string().max(64).optional(),
  // 审批时限（P0 10 分钟、P1 30 分钟、P2 24 小时），超时一律按拒绝处理
  expiresAt: IsoDateTime,
  evidenceIds: z.array(EvidenceId),
});
export type RiskAction = z.infer<typeof RiskAction>;

export const RiskBrief = z.object({
  verdict: RiskVerdict,
  // 批次引用：名单本身在证据库里
  batchRef: EvidenceId,
  batchSize: z.number().int().nonnegative(),
  evidence: z.array(RiskEvidenceRef),
  actions: z.array(RiskAction),
  confidence: RiskConfidence,
  urgency: RiskUrgency,
  // 紧急程度的计算依据（代码写）
  urgencyReason: z.string().max(300),
  unknowns: z.array(z.string().max(200)).max(10),
  // 模型写的事件简报
  summary: z.string().max(800),
  // 模型提过的假设（研判过程展示用）
  hypotheses: z.array(z.string().max(200)).max(10).default([]),
  validation: z.object({
    passed: z.boolean(),
    issues: z.array(z.string()),
    // true：模型的结论没过校验，被代码改判为 INCONCLUSIVE
    downgraded: z.boolean(),
    // 模型被退回重写了几次（最多 1 次）
    rewrites: z.number().int().min(0).max(1),
  }),
});
export type RiskBrief = z.infer<typeof RiskBrief>;

// ---------- 研判要读的批次数据（只读端口） ----------

// 一个账号在时间窗里的抽奖聚合（按中奖记录算，兜底奖也算）
export const UserDrawStats = z.object({
  userId: Id,
  draws: z.number().int().nonnegative(),
  highValueWins: z.number().int().nonnegative(),
  firstDrawAt: IsoDateTime,
  lastDrawAt: IsoDateTime,
  // 相邻两次抽奖的间隔（毫秒），最多 20 个
  gapsMs: z.array(z.number().int().nonnegative()).max(20),
});
export type UserDrawStats = z.infer<typeof UserDrawStats>;

export const ActivityDrawsResult = z.object({
  activityId: Id,
  window: RiskWindow,
  users: z.array(UserDrawStats),
  // 截断：账号数超过上限时只返回抽奖最多的那些
  truncated: z.boolean(),
  highValueAwards: z.array(z.number().int()),
  // 高价值奖品的总库存和剩余（紧急程度用）
  highValueStock: z.object({ total: z.number().int().nonnegative(), remaining: z.number().int() }),
  dataAsOf: IsoDateTime,
});
export type ActivityDrawsResult = z.infer<typeof ActivityDrawsResult>;

export const ACTIVITY_DRAWS_MAX_USERS = 2000;

// 本活动风险名单里由研判处置的记录（activity_risk_action）
export const RiskActionRecord = z.object({
  actionId: Id,
  activityId: Id,
  userId: Id,
  status: z.enum(["ACTIVE", "EXPIRED", "REVOKED"]),
  runId: Id.nullable(),
  // 处置依据快照：当时的画像 version、等级、标签、命中原因
  snapshot: z.record(z.string(), z.unknown()),
  createdAt: IsoDateTime,
  revokedAt: IsoDateTime.nullable(),
  revokeSource: z.string().max(128).nullable(),
});
export type RiskActionRecord = z.infer<typeof RiskActionRecord>;

export interface RiskBatchPort {
  // 时间窗 [from, to) 里在这个活动抽过奖的账号
  activityDraws(activityId: string, from: string, to: string): Promise<ActivityDrawsResult>;
  // 这个活动的风险名单（研判处置的、仍然 ACTIVE 的）
  activeRiskActions(activityId: string): Promise<RiskActionRecord[]>;
}

// 研判读的舆情样本（同时段有没有攻略外传）：只给计数和几条原文，原文是不可信内容
export interface RiskOpinionPort {
  samples(activityId: string, label: string, from: string, to: string): Promise<{ texts: number; users: number; examples: string[] }>;
}

// 命令网关的两条风控命令（plan-phase2.md D5：同时写进策略已有的黑名单规则）
export const ADD_TO_RISK_LIST = "ADD_TO_RISK_LIST";
export const REMOVE_FROM_RISK_LIST = "REMOVE_FROM_RISK_LIST";
// 命令 payload 的值都是字符串（和票据哈希的规范化一致）；userIds 用逗号连接、按字典序排好
export interface RiskListPayload {
  activityId: string;
  userIds: string;
  actionId: string;
  runId: string;
  reason: string;
  [k: string]: string;
}
