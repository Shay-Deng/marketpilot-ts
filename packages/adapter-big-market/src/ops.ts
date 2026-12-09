import { z } from "zod";
import type { AgentAdapterClient } from "./client.js";

// 运营侧接口（不经过 Agent）：ES 明细查询与低频统计、真实底座的故障注入、依赖健康

export const RaffleOrderDoc = z.object({
  orderId: z.string(),
  userId: z.string(),
  activityId: z.string(),
  strategyId: z.string().nullish(),
  orderState: z.string(),
  orderTime: z.string().nullish(),
});
export const RaffleOrderPage = z.object({
  dataAsOf: z.string(),
  syncedUpTo: z.string().nullish(),
  total: z.number(),
  orders: z.array(z.record(z.string(), z.unknown())),
});
export type RaffleOrderPage = z.infer<typeof RaffleOrderPage>;

export const RaffleStats = z.record(z.string(), z.unknown());

export const InjectResult = z.object({
  scenario: z.string(),
  targetUserId: z.string(),
  activityId: z.string(),
  ticketText: z.string(),
  expected: z.record(z.string(), z.unknown()),
  reportedAt: z.string(),
  notes: z.record(z.string(), z.unknown()).nullish(),
});
export type InjectResult = z.infer<typeof InjectResult>;

export const AdapterHealth = z.object({
  at: z.string(),
  baseMysql: z.boolean(),
  ownMysql: z.boolean(),
  redis: z.boolean(),
  es: z.boolean(),
  sendAwardConsumers: z.number(),
  injectEnabled: z.boolean(),
  // 底座日志决策索引（S3/S4 的真实决策来源）；老版本 agent-adapter 没有这个字段
  decisionLog: z
    .object({ enabled: z.boolean(), indexed: z.number(), lastIndexedAt: z.string(), error: z.string() })
    .optional(),
});
export type AdapterHealth = z.infer<typeof AdapterHealth>;

// 一键降级的状态（agent-adapter GET /agent/v1/degrade）：degraded 时带窗口信息，否则带最近一次已结束的窗口
export const DegradeStatus = z.object({
  degraded: z.boolean(),
  maxSeconds: z.number(),
  now: z.string(),
  windowId: z.number().optional(),
  reason: z.string().optional(),
  openedBy: z.string().optional(),
  openedAt: z.string().optional(),
  expiresAt: z.string().optional(),
  remainingSec: z.number().optional(),
  last: z
    .object({
      windowId: z.number(),
      reason: z.string(),
      openedBy: z.string(),
      openedAt: z.string(),
      closedAt: z.string().nullish(),
      closedBy: z.string().nullish(),
      closeReason: z.string().nullish(),
    })
    .optional(),
});
export type DegradeStatus = z.infer<typeof DegradeStatus>;

function qs(params: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

export class BigMarketOps {
  private readonly client: AgentAdapterClient;

  constructor(client: AgentAdapterClient) {
    this.client = client;
  }

  async raffleOrders(q: { userId?: string; activityId?: string; state?: string; from?: string; to?: string; size?: number }): Promise<RaffleOrderPage> {
    return RaffleOrderPage.parse(await this.client.request("GET", `/agent/v1/es/raffle-orders${qs(q)}`));
  }

  async raffleStats(q: { activityId: string; from: string; to: string; interval?: string }): Promise<Record<string, unknown>> {
    return RaffleStats.parse(await this.client.request("GET", `/agent/v1/es/raffle-stats${qs(q)}`));
  }

  // 注入要在真实底座上抽几十次奖，放宽超时；F1 批量（工单突发演示）要抽上百次，再放宽
  async inject(scenario: string, seed: number, stuckUsers?: number): Promise<InjectResult> {
    const body = stuckUsers ? { scenario, seed, stuckUsers } : { scenario, seed };
    return InjectResult.parse(await this.client.request("POST", "/agent/v1/inject", body, stuckUsers && stuckUsers > 3 ? 300_000 : 120_000));
  }

  // 恢复注入改过的底座状态（Redis 库存、规则树连线）
  async reset(): Promise<{ restored: number }> {
    return z.object({ restored: z.number() }).parse(await this.client.request("POST", "/agent/v1/inject/reset", {}));
  }

  // 抽奖页新用户的体验积分：走底座自己的返利消息入账，每个用户只发一次
  async welcomeCredit(userId: string): Promise<{ userId: string; amount: number }> {
    return z.object({ userId: z.string(), amount: z.number() }).parse(await this.client.request("POST", "/agent/v1/demo/welcome-credit", { userId }));
  }

  async degradeStatus(): Promise<DegradeStatus> {
    return DegradeStatus.parse(await this.client.request("GET", "/agent/v1/degrade"));
  }

  async health(): Promise<AdapterHealth> {
    return AdapterHealth.parse(await this.client.request("GET", "/agent/v1/health"));
  }
}
