import { Annotation } from "@langchain/langgraph";
import type { EvidenceLevel, RcaReport, StageId, TimeWindow } from "@marketpilot/contracts";
import type { BreakResult, ChainSnapshot } from "@marketpilot/operators";

// RCA 图的 State（design.md §分层上下文 State 的 reducer；plan.md M5）
// messages 追加、可按 id 删除；constraints 只增不减；evidence 按 evidenceId 合并；hypothesis 和 status 覆盖

// 证据类型：工具原始结果是 RAW（L1），其余由算子产生
export const EVIDENCE_KINDS = ["RAW", "BREAK", "EXPECTED_OUTCOME", "NO_BREAK", "STAGE_STATS", "CHANGE", "CONFIG_DEFECT"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface EvidenceRef {
  evidenceId: string;
  level: EvidenceLevel;
  stage: StageId | null;
  kind: EvidenceKind;
  source: string;
  summary: string;
}

export interface RcaInput {
  ticketText: string;
  userId?: string | undefined;
  activityId?: string | undefined;
  reportedAt?: string | undefined;
  drawAt?: string | undefined;
  drawAwardId?: string | undefined;
  // 分诊在入口已经做过的抽取（design §工作流③）：有就不再调模型
  extracted?: { userId: string; activityId: string; claim: string } | undefined;
}

export interface Extracted {
  userId: string;
  activityId: string;
  window: TimeWindow;
  // 工单诉求的一句话概括（最多 200 字），后续节点只看它，不再看工单原文
  claim: string;
}

export interface PendingCall {
  tool: string;
  args: Record<string, unknown>;
  reason: string;
}

// L4 最近的工具结果；remove 为 true 时表示删除同 id 的消息
export interface StateMessage {
  id: string;
  text: string;
  remove?: boolean;
}

export type RcaStatus = "RUNNING" | "DONE";

function mergeMessages(left: StateMessage[], right: StateMessage | StateMessage[]): StateMessage[] {
  const updates = Array.isArray(right) ? right : [right];
  let out = [...left];
  for (const m of updates) {
    if (m.remove) out = out.filter((x) => x.id !== m.id);
    else out = [...out.filter((x) => x.id !== m.id), m];
  }
  return out;
}

const sum = (a: number, b: number) => a + b;

export const RcaState = Annotation.Root({
  runId: Annotation<string>,
  input: Annotation<RcaInput>,
  extracted: Annotation<Extracted | null>({ reducer: (_a, b) => b, default: () => null }),
  // 只增不减、去重
  constraints: Annotation<string[]>({
    reducer: (a, b) => [...new Set([...a, ...b])],
    default: () => [],
  }),
  // 按 evidenceId 合并
  evidence: Annotation<Record<string, EvidenceRef>>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  messages: Annotation<StateMessage[], StateMessage | StateMessage[]>({
    reducer: mergeMessages,
    default: () => [],
  }),
  snapshot: Annotation<ChainSnapshot | null>({ reducer: (_a, b) => b, default: () => null }),
  breakResult: Annotation<BreakResult | null>({ reducer: (_a, b) => b, default: () => null }),
  // 已经取到的关联数据（按工具名覆盖），算子做多源关联时用
  collected: Annotation<Record<string, unknown>>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  hypothesis: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  pending: Annotation<PendingCall | null>({ reducer: (_a, b) => b, default: () => null }),
  // 模型决策轮数（hypothesize 的次数）
  rounds: Annotation<number>({ reducer: sum, default: () => 0 }),
  // 连续没有新证据的轮数（覆盖）
  noNewEvidenceRounds: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  // 循环检测用的调用键（追加），恢复时按顺序重放进 LoopDetector
  callKeys: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
  budget: Annotation<{ spent: number; calls: number }>({
    reducer: (_a, b) => b,
    default: () => ({ spent: 0, calls: 0 }),
  }),
  // 提前终止的原因；非空时直接出 INCONCLUSIVE
  stopReason: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  draft: Annotation<unknown>({ reducer: (_a, b) => b, default: () => null }),
  validationIssues: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
  reportAttempts: Annotation<number>({ reducer: sum, default: () => 0 }),
  // 最终报告（字段名不能和节点名 report 重复）
  finalReport: Annotation<RcaReport | null>({ reducer: (_a, b) => b, default: () => null }),
  status: Annotation<RcaStatus>({ reducer: (_a, b) => b, default: () => "RUNNING" }),
  // 图节点执行次数（评测的"步数"口径，plan.md §3 #11）
  steps: Annotation<number>({ reducer: sum, default: () => 0 }),
  modelRounds: Annotation<number>({ reducer: sum, default: () => 0 }),
});

export type RcaStateT = typeof RcaState.State;
export type RcaUpdate = typeof RcaState.Update;
