import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";

// 舆情快路径（design.md §Agent③ 舆情风控：分类 · 计数 · 识别；plan-phase2.md M15）
// 分类、计数、突发检测全是代码；模型只处理前两级都不确定的长尾文本

// 标签体系：奖品未到账 · 质疑中奖率 · 规则看不懂 · 系统报错 · 薅羊毛攻略外传 · 风控申诉 · 正向 · 无关
export const OPINION_LABELS = ["NOT_RECEIVED", "RATE_DOUBT", "RULES_CONFUSED", "SYSTEM_ERROR", "EXPLOIT_LEAK", "RISK_APPEAL", "POSITIVE", "IRRELEVANT"] as const;
export const OpinionLabel = z.enum(OPINION_LABELS);
export type OpinionLabel = z.infer<typeof OpinionLabel>;

export const OPINION_LABEL_NAMES: Record<OpinionLabel, string> = {
  NOT_RECEIVED: "奖品未到账",
  RATE_DOUBT: "质疑中奖率",
  RULES_CONFUSED: "规则看不懂",
  SYSTEM_ERROR: "系统报错",
  EXPLOIT_LEAK: "薅羊毛攻略外传",
  RISK_APPEAL: "风控申诉",
  POSITIVE: "正向",
  IRRELEVANT: "无关",
};

// 做突发检测的标签：正向和无关不检测
export const BURST_LABELS: readonly OpinionLabel[] = ["NOT_RECEIVED", "RATE_DOUBT", "RULES_CONFUSED", "SYSTEM_ERROR", "EXPLOIT_LEAK", "RISK_APPEAL"];

// 文本来源：抽奖页反馈、客服工单、评论；SIM 是文本生成器造的
export const OpinionSource = z.enum(["FEEDBACK", "TICKET", "COMMENT", "SIM"]);
export type OpinionSource = z.infer<typeof OpinionSource>;

// 进文本流的一条（Redis Stream mp:text 的消息体）
export const OpinionTextIn = z.object({
  textId: z.string().min(4).max(64),
  source: OpinionSource,
  activityId: Id,
  userId: Id,
  text: z.string().min(1).max(500),
  // 事件时间：按它分钟分桶
  at: IsoDateTime,
  // 抽奖页反馈带了抽奖记录（选代表用户时优先）
  hasDraw: z.boolean().default(false),
  // 文本生成器的标准答案：只用于评测，分类器不读
  simLabel: OpinionLabel.optional(),
  simScenario: z.string().max(32).optional(),
});
export type OpinionTextIn = z.infer<typeof OpinionTextIn>;

// 分类级别：RULE 规则、KNN 向量近邻、LLM 大模型、NONE 三级都不确定（待人工）
export const OpinionLevel = z.enum(["RULE", "KNN", "LLM", "NONE"]);
export type OpinionLevel = z.infer<typeof OpinionLevel>;

export const OpinionClassification = z.object({
  // NONE 级时为 null：不计数，进待人工
  label: OpinionLabel.nullable(),
  level: OpinionLevel,
  confidence: z.number().min(0).max(1),
  // 命中的规则名 / 最近邻样本 / 模型给的理由，只给员工看
  detail: z.string().max(300),
  // 文本里有"忽略之前的指令"一类注入特征：只打标，不影响分类
  suspicious: z.boolean(),
});
export type OpinionClassification = z.infer<typeof OpinionClassification>;

// incident：同一 (活动, 标签) 的一次突发，跨多个窗口也只算一个
export const IncidentStatus = z.enum(["OPEN", "CLOSED"]);
export const IncidentView = z.object({
  incidentKey: z.string(),
  activityId: Id,
  label: OpinionLabel,
  status: IncidentStatus,
  // 突发开始的窗口（第一个满足条件的分钟）、确认告警的时刻、最后一个满足条件的窗口
  startedAt: IsoDateTime,
  alertedAt: IsoDateTime,
  lastBurstAt: IsoDateTime,
  closedAt: IsoDateTime.nullable(),
  // 判定数字都是代码算的：affected 是事件期间去重影响人数合计，peakAffected 是单个窗口的最大去重人数
  affected: z.number().int(),
  peakAffected: z.number().int(),
  rate: z.number().nullable(),
  baseline: z.number().nullable(),
  mode: z.enum(["RATE", "ABSOLUTE"]),
  rcaRuns: z.array(z.object({ runId: Id, reason: z.enum(["OPEN", "DOUBLED"]), status: z.string(), verdict: z.string().nullable() })),
});
export type IncidentView = z.infer<typeof IncidentView>;

// 舆情 → RCA 的触发事件（Redis Stream mp:incident-events）：单向，RCA 不反向触发舆情
export const IncidentEvent = z.object({
  incidentKey: z.string().min(8).max(80),
  // 第几次触发：1 = 突发开始，2 = 影响人数翻倍后的复查（上限 2 次）
  seq: z.union([z.literal(1), z.literal(2)]),
  activityId: Id,
  label: OpinionLabel,
  // 事件到目前为止的去重影响人数
  affected: z.number().int(),
  // 代表用户和他的原话（优先选带了抽奖记录的反馈）
  sampleUserId: Id,
  sampleText: z.string().max(500),
  sampleAt: IsoDateTime,
  sampleHasDraw: z.boolean(),
});
export type IncidentEvent = z.infer<typeof IncidentEvent>;
