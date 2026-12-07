import { Annotation } from "@langchain/langgraph";
import type { RiskBrief, RiskTrigger } from "@marketpilot/contracts";
import type { ReportArgs } from "./schemas.js";

// 研判图的 State（design.md §研判 Agent 的内部流程；和 RCA 同一套骨架）：证据按 id 合并，预算和循环检测的调用键随 checkpoint 保存

export interface RiskInput {
  activityId: string;
  trigger: RiskTrigger;
  // 告警说明（唤醒包里的"告警：哪个信号、哪个窗口、实际数值和阈值"）
  ticketText: string;
}

// 一条证据在 State 里的视图（类型、指向由代码写）
export interface FactRef {
  evidenceId: string;
  type: string;
  direction: string;
  summary: string;
  metrics: Record<string, unknown>;
}

export interface PendingCall {
  tool: string;
  args: Record<string, unknown>;
  expect: string;
}

const sum = (a: number, b: number) => a + b;
const last = <T>(_a: T, b: T) => b;

export const RiskState = Annotation.Root({
  runId: Annotation<string>,
  input: Annotation<RiskInput>,
  // 批次证据和上下文证据的 id；批次成员给工具的前置检查用
  batchRef: Annotation<string | null>({ reducer: last, default: () => null }),
  contextRef: Annotation<string | null>({ reducer: last, default: () => null }),
  members: Annotation<string[]>({ reducer: last, default: () => [] }),
  facts: Annotation<Record<string, FactRef>>({ reducer: (a, b) => ({ ...a, ...b }), default: () => ({}) }),
  hypotheses: Annotation<string[]>({ reducer: last, default: () => [] }),
  calledTools: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
  pending: Annotation<PendingCall | null>({ reducer: last, default: () => null }),
  rounds: Annotation<number>({ reducer: sum, default: () => 0 }),
  callKeys: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }),
  budget: Annotation<{ spent: number; calls: number }>({ reducer: last, default: () => ({ spent: 0, calls: 0 }) }),
  stopReason: Annotation<string | null>({ reducer: last, default: () => null }),
  draft: Annotation<ReportArgs | null>({ reducer: last, default: () => null }),
  issues: Annotation<string[]>({ reducer: last, default: () => [] }),
  rewrites: Annotation<number>({ reducer: sum, default: () => 0 }),
  brief: Annotation<RiskBrief | null>({ reducer: last, default: () => null }),
  status: Annotation<"RUNNING" | "DONE">({ reducer: last, default: () => "RUNNING" }),
  steps: Annotation<number>({ reducer: sum, default: () => 0 }),
  modelRounds: Annotation<number>({ reducer: sum, default: () => 0 }),
});

export type RiskStateT = typeof RiskState.State;
export type RiskUpdate = typeof RiskState.Update;
