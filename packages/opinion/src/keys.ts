import { createHash } from "node:crypto";
import type { OpinionLabel } from "@marketpilot/contracts";

// Redis 里的舆情计数（design §计数：完全不用模型）
//   (活动, 标签, 分钟) 一个 HyperLogLog 统计去重影响人数（一个用户刷 10 条只算 1 人）
//   (活动, 分钟) 一个 Hash 记各标签的文本条数
//   key 带 {活动} hash tag：同一活动的 key 落在同一个槽，跨分钟 PFCOUNT 合并可以一次算

export const TEXT_STREAM = "mp:text";
export const TEXT_GROUP = "opinion";
export const INCIDENT_STREAM = "mp:incident-events";
export const INCIDENT_GROUP = "rca-trigger";
export const MINUTE = 60_000;
// 分钟 key 保留 2 天：基线只看 60 分钟，留余量给回看
export const OPINION_TTL_S = 2 * 86_400;

export const opKeys = {
  affected: (activityId: string, label: OpinionLabel, minuteMs: number) => `mp:op:{${activityId}}:u:${label}:${minuteMs}`,
  counts: (activityId: string, minuteMs: number) => `mp:op:{${activityId}}:c:${minuteMs}`,
  // 检测任务要算的 (活动|标签)，score = 最近一条文本的事件时间
  active: () => "mp:op:active",
  // 有进行中事件的 (活动|标签)：没有新文本也要接着算，直到关闭
  open: () => "mp:op:open",
  state: (activityId: string, label: OpinionLabel) => `mp:op:{${activityId}}:state:${label}`,
  // 最近一次判定（看板用）
  last: (activityId: string, label: OpinionLabel) => `mp:op:{${activityId}}:last:${label}`,
  // 全局：每分钟各级处理了多少条（门禁：前两级 ≥ 85%）
  levels: (minuteMs: number) => `mp:op:levels:${minuteMs}`,
  // 行为流（M13）的参与人数：每分钟一个 HyperLogLog，格式和 apps/stream 一致
  participants: (activityId: string, minuteMs: number) => `mp:act:{${activityId}}:uv:${minuteMs}`,
  // RCA 抢占（design §不重复触发：SET incidentKey runId NX EX 7200）
  rcaClaim: (incidentKey: string, seq: number) => `mp:incident-rca:${incidentKey}:${seq}`,
  detectorLock: () => "mp:op:detector-lock",
};

export const minuteOf = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;

// incidentKey = hash(活动, 标签, 突发开始的窗口)
export function incidentKeyOf(activityId: string, label: OpinionLabel, startMs: number): string {
  return `inc_${createHash("sha256").update(`${activityId}|${label}|${startMs}`).digest("hex").slice(0, 24)}`;
}
