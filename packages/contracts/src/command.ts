import { z } from "zod";
import { Id } from "./common.js";

// 命令信封（design.md §命令信封）。第 1 阶段只定义类型，不实现，演示环境不挂载任何命令端口实现
export const CommandActor = z.object({ userId: Id, runId: Id, stepId: Id });

export function commandEnvelope<P extends z.ZodType>(payload: P) {
  return z.object({
    // 命令类型，如 "SUBMIT_STRATEGY_CONFIG" / "REISSUE_AWARD"
    type: z.string().min(1),
    // 业务参数，模型只能提议这一部分
    payload,
    // 幂等键：同一业务动作只执行一次
    idempotencyKey: Id,
    // 期望的配置版本号：审批后配置被别人改过就拒绝
    expectedRevision: z.number().int().min(0).optional(),
    // 审批票据，绑定 payload 的哈希
    approvalTicket: z.string().min(1).optional(),
    // true 时只试执行，不落库
    dryRun: z.boolean(),
    // 审计字段，由 Harness 填写
    actor: CommandActor,
  });
}

export interface CommandEnvelope<P> {
  type: string;
  payload: P;
  idempotencyKey: string;
  expectedRevision?: number;
  approvalTicket?: string;
  dryRun: boolean;
  actor: { userId: string; runId: string; stepId: string };
}

export const CommandStatus = z.enum(["ACCEPTED", "DONE", "ALREADY_DONE", "REJECTED", "FAILED"]);
export type CommandStatus = z.infer<typeof CommandStatus>;

export interface CommandResult {
  status: CommandStatus;
  idempotencyKey: string;
  message?: string;
  // 网关回的详情（如 Copilot 提交后的配置哈希、装配回读）
  detail?: Record<string, unknown>;
}

// 命令端口：第 1 阶段只有接口声明，没有任何实现
export interface MarketingCommandPort {
  execute<P>(command: CommandEnvelope<P>): Promise<CommandResult>;
}
