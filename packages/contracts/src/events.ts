import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";
import { CopilotInterrupt, CopilotResult } from "./copilot.js";
import { FaqReport } from "./knowledge.js";
import { RcaReport } from "./rca-report.js";
import { RiskBrief } from "./risk-brief.js";
import { ToolErrorCode } from "./tool-result.js";

// SSE 业务事件（design.md §实现蓝图/SSE 事件类型）。图内部的节点事件不直接暴露，由事件适配层转换
const base = { runId: Id, seq: z.number().int().min(1), at: IsoDateTime };

export const RunStartedEvent = z.object({
  ...base,
  type: z.literal("run.started"),
  payload: z.object({ agent: z.string(), traceId: z.string().optional() }),
});
export const StepStartedEvent = z.object({
  ...base,
  type: z.literal("step.started"),
  payload: z.object({ step: z.string(), title: z.string(), round: z.number().int().optional() }),
});
export const ToolCalledEvent = z.object({
  ...base,
  type: z.literal("tool.called"),
  payload: z.object({ callId: z.string(), tool: z.string(), args: z.unknown(), reason: z.string().optional() }),
});
export const ToolResultEvent = z.object({
  ...base,
  type: z.literal("tool.result"),
  payload: z.object({
    callId: z.string(),
    tool: z.string(),
    ok: z.boolean(),
    errorCode: ToolErrorCode.optional(),
    evidenceIds: z.array(z.string()),
    summary: z.string(),
    durationMs: z.number().min(0),
  }),
});
export const MessageDeltaEvent = z.object({
  ...base,
  type: z.literal("message.delta"),
  payload: z.object({ text: z.string() }),
});
export const ApprovalRequestedEvent = z.object({
  ...base,
  type: z.literal("approval.requested"),
  payload: z.object({ ticketId: z.string(), summary: z.string() }),
});
export const ApprovalResolvedEvent = z.object({
  ...base,
  type: z.literal("approval.resolved"),
  payload: z.object({ ticketId: z.string(), decision: z.enum(["APPROVED", "REJECTED", "EXPIRED"]) }),
});
export const RunCompletedEvent = z.object({
  ...base,
  type: z.literal("run.completed"),
  payload: z.object({ report: RcaReport, stats: z.object({ steps: z.number().int(), modelRounds: z.number().int(), durationMs: z.number() }) }),
});
export const RunFailedEvent = z.object({
  ...base,
  type: z.literal("run.failed"),
  payload: z.object({ message: z.string() }),
});
export const RunCancelledEvent = z.object({
  ...base,
  type: z.literal("run.cancelled"),
  payload: z.object({ reason: z.string().optional() }),
});

// Copilot：图停下来等人（反问或审批）；Copilot 结束（plan-phase2.md M11）。RCA 不用这两种
export const CopilotWaitingEvent = z.object({
  ...base,
  type: z.literal("copilot.waiting"),
  payload: CopilotInterrupt,
});
export const CopilotCompletedEvent = z.object({
  ...base,
  type: z.literal("copilot.completed"),
  payload: z.object({ result: CopilotResult, durationMs: z.number() }),
});

// 规则答疑结束（plan-phase2.md M14）：faq run 的报告
export const FaqCompletedEvent = z.object({
  ...base,
  type: z.literal("faq.completed"),
  payload: z.object({ report: FaqReport, durationMs: z.number() }),
});

// 风控研判完成（plan-phase2.md M16）
export const RiskCompletedEvent = z.object({
  ...base,
  type: z.literal("risk.completed"),
  payload: z.object({ brief: RiskBrief, durationMs: z.number() }),
});

export const RunEvent = z.discriminatedUnion("type", [
  RunStartedEvent,
  StepStartedEvent,
  ToolCalledEvent,
  ToolResultEvent,
  MessageDeltaEvent,
  ApprovalRequestedEvent,
  ApprovalResolvedEvent,
  RunCompletedEvent,
  RunFailedEvent,
  RunCancelledEvent,
  CopilotWaitingEvent,
  CopilotCompletedEvent,
  FaqCompletedEvent,
  RiskCompletedEvent,
]);
export type RunEvent = z.infer<typeof RunEvent>;
export type RunEventType = RunEvent["type"];

// 事件落库前还没有 seq，由事件仓库分配
export type RunEventDraft = RunEvent extends infer E ? (E extends RunEvent ? Omit<E, "seq" | "at"> : never) : never;

export const RUN_EVENT_TYPES = RunEvent.options.map((o) => o.shape.type.value);
