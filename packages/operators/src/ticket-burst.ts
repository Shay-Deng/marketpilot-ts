import { median } from "./window-count.js";

// 工单突发（design.md §工作流③ 计数与突发：完全不用模型）：纯函数，状态由调用方存
//   看最近 10 分钟滑动窗口的去重投诉人数；"超过基线 k 倍"和"≥ N 人"同时满足才算突发，连续 2 次满足才告警
//   基线 = 过去 60 分钟里各个 10 分钟窗口去重人数的中位数；数据不足 60 分钟时只看绝对人数
//   只用绝对人数：影响率的分母（参与人数）来自行为流，行为流已随风控下架
//   突发只决定告警和优先级，归并、分组、核对、补发不看它

export interface TicketBurstParams {
  k: number;
  minDistinct: number;
  consecutive: number;
  windowMinutes: number;
  baselineMinutes: number;
}

export const DEFAULT_TICKET_BURST: TicketBurstParams = { k: 3, minDistinct: 50, consecutive: 2, windowMinutes: 10, baselineMinutes: 60 };

export interface TicketBurstInput {
  // 当前 10 分钟窗口的去重投诉人数
  current: number;
  // 过去 60 分钟里各个 10 分钟窗口的去重人数（每分钟一个，都在当前窗口之前结束）
  history: number[];
  // 这个 (活动, 标签) 有数据的分钟数；不足 baselineMinutes 时只看绝对人数
  coveredMinutes: number;
}

export interface TicketBurstDecision {
  burst: boolean;
  distinct: number;
  // 数据不足 60 分钟时为 null
  baseline: number | null;
  reason: string;
}

export function decideTicketBurst(i: TicketBurstInput, p: TicketBurstParams = DEFAULT_TICKET_BURST): TicketBurstDecision {
  const baseline = i.coveredMinutes >= p.baselineMinutes && i.history.length > 0 ? median(i.history) : null;
  const n = i.current;
  if (n < p.minDistinct) return { burst: false, distinct: n, baseline, reason: `10 分钟去重投诉 ${n} 人 < ${p.minDistinct}` };
  if (baseline !== null && baseline > 0 && n <= p.k * baseline)
    return { burst: false, distinct: n, baseline, reason: `10 分钟去重投诉 ${n} 人，未超过基线 ${baseline} 人的 ${p.k} 倍` };
  const why =
    baseline === null
      ? `数据不足 ${p.baselineMinutes} 分钟，只看绝对人数：${n} 人 ≥ ${p.minDistinct}`
      : baseline === 0
        ? `基线为 0，${n} 人 ≥ ${p.minDistinct}`
        : `10 分钟去重投诉 ${n} 人，超过基线 ${baseline} 人的 ${p.k} 倍，且 ≥ ${p.minDistinct}`;
  return { burst: true, distinct: n, baseline, reason: why };
}

export interface TicketBurstState {
  // 连续满足的次数
  streak: number;
  // 这个 incident 已经告警过：一个 incident 只告警一次
  alerted: boolean;
}

export function stepTicketBurst(s: TicketBurstState, burst: boolean, p: TicketBurstParams = DEFAULT_TICKET_BURST): { state: TicketBurstState; alert: boolean } {
  if (!burst) return { state: { streak: 0, alerted: s.alerted }, alert: false };
  const streak = s.streak + 1;
  if (!s.alerted && streak >= p.consecutive) return { state: { streak, alerted: true }, alert: true };
  return { state: { streak, alerted: s.alerted }, alert: false };
}
