import {
  type MarketingReadPort,
  READ_PORT_METHODS,
  READ_PORT_SCHEMAS,
  type ReadPortMethod,
  STAGE_NAMES,
  type TimeWindow,
} from "@marketpilot/contracts";
import type { AnyTool } from "./registry.js";

// 把读端口的 15 个方法包成 name@v1 工具（design.md §为什么不让模型直接写 SQL：参数化查询模板）
// 读到的原始记录是 L1 背景证据；断点、关联等更高等级的证据由算子产生

const DESCRIPTIONS: Record<ReadPortMethod, string> = {
  getAccountQuota: "S1 查用户在活动里的抽奖次数剩余和扣减记录",
  getRaffleOrder: "S2 查用户的抽奖订单及状态",
  getChainDecision: "S3 查责任链命中了哪个节点（黑名单 / 风险名单 / 权重 / 默认）",
  getTreeDecision: "S4 查规则树的走向（次数锁 / 库存 / 兜底）和走兜底的原因",
  getStockSnapshot: "S5 查奖品库存快照：Redis 剩余、数据库剩余、扣减流水、库存位锁",
  getAwardRecord: "S6 查用户的中奖记录",
  getAwardTask: "S7 查发奖任务状态（创建 / 完成 / 失败）和重试次数",
  getRewardLedger: "S8 查积分 / 权益入账记录",
  getActivityConfig: "查活动配置、规则树连线和配置变更记录",
  getAssemblyStatus: "S5 查活动策略是否已装配",
  getRiskListMembership: "S3 查用户是否在活动风险名单里",
  getAwardHold: "S6 查高价值奖品的待发放复核记录",
  getStageStats: "查同时段同阶段的聚合：多少用户在这个阶段出现异常",
  getOpsEvents: "查运维事件：消费者上下线、人工改库存、配置变更、活动开放与装配",
  getDrawDistribution: "查活动在时间窗里的出奖分布（默认抽奖、规则树接管前）和每个奖品的配置概率，用于判断概率表是否出问题",
};

// 结果里各类记录的条数，用于摘要
function countRecords(result: Record<string, unknown>): string {
  const parts = Object.entries(result)
    .filter(([, v]) => Array.isArray(v))
    .map(([k, v]) => `${k} ${(v as unknown[]).length} 条`);
  return parts.join("，");
}

// 库存类结果不是"记录条数"：awards 1 条的意思是查了 1 个奖品的库存，模型曾把它读成"库存记录只有 1 条、却中奖 5 次"。
// 这两类直接写出关键数值，其余仍按条数
function describe(method: string, result: Record<string, unknown>): string | null {
  if (method === "getStockSnapshot") {
    const awards = (result["awards"] ?? []) as { awardId: string; redisRemaining: number | null; dbRemaining: number; deductLogCount: number }[];
    if (!awards.length) return "没有查到奖品库存";
    return awards
      .map((a) => `奖品 ${a.awardId} 的库存快照：Redis 剩余 ${a.redisRemaining ?? "（没有库存 key）"}，数据库剩余 ${a.dbRemaining}，全活动累计扣减流水 ${a.deductLogCount} 条`)
      .join("；");
  }
  if (method === "getAssemblyStatus") {
    return result["assembled"] ? `活动 ${String(result["activityId"])} 已装配（策略缓存和奖品库存都在 Redis 里）` : `活动 ${String(result["activityId"])} 未装配（Redis 里缺策略缓存或奖品库存）`;
  }
  return null;
}

// 记录的时间字段都要落在查询时间窗内，或者结果明确为空
function outsideWindow(window: TimeWindow, result: Record<string, unknown>): string | null {
  for (const [k, v] of Object.entries(result)) {
    if (!Array.isArray(v)) continue;
    for (const r of v as Record<string, unknown>[]) {
      const at = (r["at"] ?? r["createdAt"]) as string | undefined;
      if (at && (at < window.from || at >= window.to)) return `${k} 里有记录时间 ${at} 不在查询窗口内`;
    }
  }
  return null;
}

export function createReadPortTools(port: MarketingReadPort): AnyTool[] {
  return READ_PORT_METHODS.map((method): AnyTool => {
    const s = READ_PORT_SCHEMAS[method];
    const stageLabel = s.stage ? `${s.stage} ${STAGE_NAMES[s.stage]}` : "关联查询";
    return {
      name: method,
      version: 1,
      description: DESCRIPTIONS[method],
      input: s.input,
      output: s.output,
      risk: "read",
      timeoutMs: 3000,
      idempotent: true,
      concurrencySafe: true,
      cost: 1,
      execute: (args: unknown) => (port[method] as (a: unknown) => Promise<unknown>).call(port, args),
      expect: (args: Record<string, unknown>, result: Record<string, unknown>) =>
        args["window"] && args["userId"] ? outsideWindow(args["window"] as TimeWindow, result) : null,
      summarize: (_args: unknown, result: Record<string, unknown>) =>
        `${method}（${stageLabel}）：${describe(method, result) ?? (countRecords(result) || "已返回")}，数据截至 ${String(result["dataAsOf"])}`,
      toEvidence: (_args: unknown, result: Record<string, unknown>) => [
        { level: 1, stage: s.stage, summary: `${stageLabel}原始记录：${describe(method, result) ?? (countRecords(result) || "见详情")}`, payload: result },
      ],
    };
  });
}
