// 紧急程度（design.md §活动风险）：由代码按高价值库存的消耗速度算，和置信度是两回事
// 第 1 阶段只实现并测试，不接入

export type Urgency = "P0" | "P1" | "P2";

export interface UrgencyInput {
  verdict: "GANG_REENTRY" | "ACQUISITION_NORMAL" | "ACQUISITION_FRAUD" | "CONFIG_LOOPHOLE" | "INCONCLUSIVE";
  highValueInitial: number;
  highValueRemaining: number;
  // 最近 10 分钟消耗的高价值库存
  consumedLast10Min: number;
  // 这批账号拿走的高价值库存
  batchHighValueTaken: number;
  // 触发了几个信号
  signalsTriggered: number;
}

export function computeUrgency(i: UrgencyInput): Urgency {
  if (i.verdict === "INCONCLUSIVE" || i.signalsTriggered === 0) return "P2";
  const perMin = i.consumedLast10Min / 10;
  const minutesToEmpty = perMin > 0 ? i.highValueRemaining / perMin : Number.POSITIVE_INFINITY;
  const batchShare = i.highValueInitial > 0 ? i.batchHighValueTaken / i.highValueInitial : 0;
  // P0：30 分钟内抽完，且这批账号拿走的高价值库存超过 10%
  if (minutesToEmpty <= 30 && batchShare > 0.1) return "P0";
  return "P1";
}
