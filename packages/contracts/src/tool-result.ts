import { z } from "zod";

// 工具错误码（design.md §错误当作结果）
export const TOOL_ERROR_CODES = [
  "TRANSIENT",
  "INVALID_ARGS",
  "PERMISSION_DENIED",
  "CIRCUIT_OPEN",
  "NOT_FOUND",
  // 以下是 Harness 生命周期里的拦截结果，同样作为结果返回给模型
  "BUDGET_EXCEEDED",
  "LOOP_DETECTED",
  "PRECONDITION_FAILED",
  "APPROVAL_REQUIRED",
  "EXPECT_UNMET",
  "CANCELLED",
] as const;
export const ToolErrorCode = z.enum(TOOL_ERROR_CODES);
export type ToolErrorCode = z.infer<typeof ToolErrorCode>;

export const ToolError = z.object({
  code: ToolErrorCode,
  message: z.string(),
  // 字段级错误（INVALID_ARGS 时告诉模型哪个字段、为什么）
  issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  // true 表示 run 应当终止（如循环检测第二次触发），由图节点据此停止
  terminal: z.boolean().optional(),
});
export type ToolError = z.infer<typeof ToolError>;

export const ToolSuccess = z.object({
  ok: z.literal(true),
  // 给模型看的部分（可能已截断）
  data: z.unknown(),
  // 完整结果存进证据库后的 id
  evidenceIds: z.array(z.string()),
  truncated: z.boolean(),
  resultRef: z.string().optional(),
});

export const ToolFailure = z.object({
  ok: z.literal(false),
  error: ToolError,
});

export const ToolResult = z.discriminatedUnion("ok", [ToolSuccess, ToolFailure]);
export type ToolResult = z.infer<typeof ToolResult>;
export type ToolSuccess = z.infer<typeof ToolSuccess>;
export type ToolFailure = z.infer<typeof ToolFailure>;
