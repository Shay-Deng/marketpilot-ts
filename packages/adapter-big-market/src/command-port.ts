import { type CommandEnvelope, type CommandResult, CommandStatus, type MarketingCommandPort } from "@marketpilot/contracts";
import { z } from "zod";
import type { AgentAdapterClient } from "./client.js";

// 真实底座的命令端口：POST /agent/v1/commands。验票、健康门禁、幂等都在 Java 侧做（权限边界放在执行方）
export const CommandResultBody = z.object({
  status: CommandStatus,
  idempotencyKey: z.string(),
  message: z.string().nullish(),
  detail: z.record(z.string(), z.unknown()).nullish(),
});
export type CommandResultBody = z.infer<typeof CommandResultBody>;

export interface BigMarketCommandResult extends CommandResult {
  detail?: Record<string, unknown>;
}

function toResult(b: CommandResultBody): BigMarketCommandResult {
  return { status: b.status, idempotencyKey: b.idempotencyKey, ...(b.message ? { message: b.message } : {}), ...(b.detail ? { detail: b.detail } : {}) };
}

export class BigMarketCommandPort implements MarketingCommandPort {
  private readonly client: AgentAdapterClient;

  constructor(client: AgentAdapterClient) {
    this.client = client;
  }

  async execute<P>(command: CommandEnvelope<P>): Promise<BigMarketCommandResult> {
    // Java 侧最多等 8 秒回读发奖结果，超时放宽到 20 秒
    const raw = await this.client.request("POST", "/agent/v1/commands", command, 20_000);
    return toResult(CommandResultBody.parse(raw));
  }

  async status(idempotencyKey: string): Promise<BigMarketCommandResult> {
    const raw = await this.client.request("GET", `/agent/v1/commands/${encodeURIComponent(idempotencyKey)}`);
    return toResult(CommandResultBody.parse(raw));
  }
}
