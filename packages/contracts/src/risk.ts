import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";

// 风控中台和增长系统的只读契约（design.md §风控中台接口与数据模型、§风控研判 第 5 步；plan-phase2.md M12）
// 中台给的是外部数据：画像、标签、命中原因都只当证据，处置动作由本项目的代码规则决定

export const RiskSubjectType = z.enum(["ACCOUNT", "DEVICE", "IP", "PHONE"]);
export type RiskSubjectType = z.infer<typeof RiskSubjectType>;

export const RiskScene = z.enum(["MARKETING", "REGISTER", "LOGIN", "ALL"]);
export type RiskScene = z.infer<typeof RiskScene>;

// LOW (< 35) / MEDIUM (35–65) / MEDIUM_HIGH (65–85) / HIGH (≥ 85)
export const RiskLevel = z.enum(["LOW", "MEDIUM", "MEDIUM_HIGH", "HIGH"]);
export type RiskLevel = z.infer<typeof RiskLevel>;

export const RiskStatus = z.enum(["ACTIVE", "EXPIRED", "REVOKED"]);
export type RiskStatus = z.infer<typeof RiskStatus>;

// 标签是两级编码：大类.子类，例如 DEVICE.GROUP_CONTROL
export const RiskLabel = z.string().regex(/^(ACCOUNT|DEVICE|BEHAVIOR|NETWORK|GANG|LIST)\.[A-Z0-9_]+$/);
export type RiskLabel = z.infer<typeof RiskLabel>;

// 命中原因：审批和申诉时唯一能拿给人看的东西；evidence 里的 IP 只到 /24，不出现手机号
export const HitReason = z.object({
  code: z.string().min(1).max(64),
  desc: z.string().max(200),
  evidence: z.record(z.string(), z.unknown()).default({}),
  weight: z.number().int().min(0).max(100),
});
export type HitReason = z.infer<typeof HitReason>;

// risk_profile：每个主体、每个场景一行
export const RiskProfile = z.object({
  subjectType: RiskSubjectType,
  subjectValue: Id,
  scene: RiskScene,
  riskScore: z.number().int().min(0).max(100),
  riskLevel: RiskLevel,
  suggestion: z.enum(["PASS", "VERIFY", "REJECT"]),
  riskLabels: z.array(RiskLabel),
  hitReasons: z.array(HitReason),
  gangId: Id.nullable(),
  gangSize: z.number().int().nonnegative().nullable(),
  source: z.enum(["MODEL", "RULE", "MANUAL", "FEEDBACK"]),
  strategyVersion: z.string().max(64).nullable(),
  firstHitAt: IsoDateTime,
  lastHitAt: IsoDateTime,
  // 人工标记可以永久（null）
  expireAt: IsoDateTime.nullable(),
  status: RiskStatus,
  version: z.number().int().positive(),
  updatedAt: IsoDateTime,
});
export type RiskProfile = z.infer<typeof RiskProfile>;

// risk_change_log 的一条：新增、升降级、过期、撤销都是一条变更，按 seq 增量同步
export const RiskChange = z.object({
  seq: z.number().int().positive(),
  subjectType: RiskSubjectType,
  subjectValue: Id,
  scene: RiskScene,
  op: z.enum(["UPSERT", "EXPIRE", "REVOKE"]),
  riskLevel: RiskLevel,
  riskLabels: z.array(RiskLabel),
  gangId: Id.nullable(),
  status: RiskStatus,
  expireAt: IsoDateTime.nullable(),
  version: z.number().int().positive(),
  changedAt: IsoDateTime,
});
export type RiskChange = z.infer<typeof RiskChange>;

export const RiskChangePage = z.object({
  changes: z.array(RiskChange),
  // 下一次调用传的 sinceSeq（本页最后一条的 seq；本页为空时等于传入的 sinceSeq）
  nextSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  dataAsOf: IsoDateTime,
});
export type RiskChangePage = z.infer<typeof RiskChangePage>;

// risk_gang：共享属性只计数不给原值
export const RiskGang = z.object({
  gangId: Id,
  mainLabels: z.array(RiskLabel),
  size: z.number().int().nonnegative(),
  sharedDevices: z.number().int().nonnegative(),
  ipSegments: z.number().int().nonnegative(),
  addresses: z.number().int().nonnegative(),
  firstSeenAt: IsoDateTime,
  lastActiveAt: IsoDateTime,
  status: z.enum(["ACTIVE", "DISBANDED"]),
});
export type RiskGang = z.infer<typeof RiskGang>;

export const LIST_CHANGES_MAX = 500;

// 风控中台（只读）："从中台系统中读取风控结果"
export interface RiskSignalPort {
  // 流水线每 60 秒调一次
  listChanges(sinceSeq: number, limit?: number): Promise<RiskChangePage>;
  // 没有画像时抛 PortError("NOT_FOUND")
  getProfile(subjectType: RiskSubjectType, subjectValue: string, scene?: RiskScene): Promise<RiskProfile>;
  getGang(gangId: string): Promise<RiskGang>;
  // 一批账号的画像（研判取批次时用）：一次最多 500 个，没有画像的不返回
  getProfiles(userIds: string[], scene?: RiskScene): Promise<RiskProfile[]>;
}

// ---------- 增长 / 渠道系统（大营销没有这套体系，由 mock 服务提供） ----------

export const AcquisitionPlan = z.object({
  planId: Id,
  channelCode: Id,
  promoter: z.string().max(64),
  region: z.string().max(64),
  activityId: Id.nullable(),
  windowStart: IsoDateTime,
  windowEnd: IsoDateTime,
  expectedSize: z.number().int().nonnegative(),
  owner: z.string().max(64),
  status: z.enum(["ACTIVE", "CLOSED"]),
});
export type AcquisitionPlan = z.infer<typeof AcquisitionPlan>;

// 注册归因：区分地推和刷量靠一人一机、接码号、注册节奏、地址变形、注册后是否正常使用
export const Registration = z.object({
  userId: Id,
  registeredAt: IsoDateTime,
  channelCode: Id.nullable(),
  planId: Id.nullable(),
  promoter: z.string().max(64).nullable(),
  region: z.string().max(64).nullable(),
  // 中台设备指纹 ID（不是 IMEI）
  deviceId: Id,
  deviceModel: z.string().max(64).nullable(),
  // 只到 /24
  ipSegment: z.string().max(32).nullable(),
  phoneKind: z.enum(["CARRIER", "VIRTUAL", "SMS_PLATFORM"]),
  // 地址归一化后的键；变形写法共用一个键，addressVariant 是第几种写法
  addressKey: z.string().max(64).nullable(),
  addressVariant: z.number().int().nonnegative(),
  activeDays7d: z.number().int().min(0).max(7),
});
export type Registration = z.infer<typeof Registration>;

export const GET_REGISTRATIONS_MAX = 500;

export interface AcquisitionPort {
  // 和时间窗 [from, to) 有交集的拉新计划；activityId 为空表示所有活动
  listPlans(q: { activityId?: string; from: string; to: string }): Promise<AcquisitionPlan[]>;
  // 一次最多 500 个；没有注册归因的用户不返回
  getRegistrations(userIds: string[]): Promise<Registration[]>;
}
