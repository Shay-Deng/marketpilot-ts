import { z } from "zod";

// 抽奖链路的 8 个阶段（design.md §链路本体）
export const STAGE_IDS = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"] as const;
export const StageId = z.enum(STAGE_IDS);
export type StageId = z.infer<typeof StageId>;

// 阶段的中文名，用于报告和演示页展示
export const STAGE_NAMES: Record<StageId, string> = {
  S1: "活动账户扣减",
  S2: "抽奖订单",
  S3: "责任链",
  S4: "规则树",
  S5: "库存",
  S6: "中奖记录",
  S7: "发奖任务",
  S8: "发奖结果",
};
