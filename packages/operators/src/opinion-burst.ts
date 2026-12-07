import { median } from "./window-count.js";

// 舆情突发检测（design §识别：舆情突发、§不重复触发）：纯函数，状态由调用方存（Redis），换实例接着算
//   影响率 = 每千名参与用户里的去重影响人数；基线 = 过去 60 分钟影响率的中位数
//   超过基线 k 倍、且影响人数 ≥ N，连续 2 个 1 分钟窗口满足才告警
//   突发持续期间后续窗口都挂在同一个事件下；最后一个满足的窗口之后安静 30 分钟才关闭
//   事件期间影响人数翻倍时报一次复查（上限一次）

export interface OpinionWindow {
  // 窗口起点（分钟对齐，毫秒）
  minuteMs: number;
  // 这一分钟参加抽奖的去重人数（行为流的 HyperLogLog）；0 表示没有数据
  participants: number;
  // 这一分钟这个标签的去重影响人数（文本流的 HyperLogLog）
  affected: number;
}

export interface BurstParams {
  k: number;
  minAffected: number;
  consecutive: number;
  baselineMinutes: number;
  quietCloseMs: number;
  // 历史不够时用的"同类活动基线"（‰）
  defaultBaselinePermille: number;
  // 基线至少要多少个有效窗口，不够就用默认基线
  minBaselinePoints: number;
}

export const DEFAULT_BURST_PARAMS: BurstParams = {
  k: 3,
  minAffected: 50,
  consecutive: 2,
  baselineMinutes: 60,
  quietCloseMs: 30 * 60_000,
  defaultBaselinePermille: 2,
  minBaselinePoints: 30,
};

export interface OpenIncident {
  // 第一个满足条件的窗口：incidentKey 由它和 (活动, 标签) 生成
  startMs: number;
  // 确认告警的时刻（第 2 个满足的窗口结束时）
  alertedMs: number;
  lastBurstMs: number;
  firstAffected: number;
  peakAffected: number;
  doubled: boolean;
}

export interface BurstState {
  streak: number;
  streakStartMs: number | null;
  open: OpenIncident | null;
}

export const emptyBurstState = (): BurstState => ({ streak: 0, streakStartMs: null, open: null });

export interface BurstDecision {
  burst: boolean;
  mode: "RATE" | "ABSOLUTE";
  // RATE 模式下的影响率（‰），ABSOLUTE 模式为 null
  rate: number | null;
  // RATE 模式是影响率基线（‰），ABSOLUTE 模式是影响人数基线
  baseline: number;
  baselineSource: "HISTORY" | "DEFAULT";
  affected: number;
  participants: number;
  reason: string;
}

export type BurstEvent = "OPEN" | "DOUBLED" | "CLOSE" | null;

const round2 = (x: number) => Math.round(x * 100) / 100;
const hasRate = (w: OpinionWindow) => w.participants > 0 && w.participants >= w.affected;

export function decideBurstWindow(history: OpinionWindow[], current: OpinionWindow, p: BurstParams): BurstDecision {
  const { affected, participants } = current;
  let mode: BurstDecision["mode"];
  let value: number;
  let baseline: number;
  let baselineSource: BurstDecision["baselineSource"];
  if (hasRate(current)) {
    mode = "RATE";
    value = round2((affected * 1000) / participants);
    const pts = history.filter(hasRate).map((w) => (w.affected * 1000) / w.participants);
    [baseline, baselineSource] = pts.length >= p.minBaselinePoints ? [round2(median(pts)), "HISTORY"] : [p.defaultBaselinePermille, "DEFAULT"];
  } else {
    // 没有参与人数（行为流没开、降级或漏了）：退回绝对人数，和过去影响人数的中位数比
    mode = "ABSOLUTE";
    value = affected;
    const pts = history.map((w) => w.affected);
    [baseline, baselineSource] = pts.length >= p.minBaselinePoints ? [median(pts), "HISTORY"] : [0, "DEFAULT"];
  }
  const unit = mode === "RATE" ? "‰" : " 人";
  const shown = mode === "RATE" ? `影响率 ${value}‰` : `影响 ${value} 人`;
  let burst = false;
  let reason: string;
  if (affected < p.minAffected) reason = `影响人数 ${affected} < ${p.minAffected}`;
  else if (baseline > 0 && value <= p.k * baseline) reason = `${shown} 未超过基线 ${baseline}${unit} 的 ${p.k} 倍`;
  else {
    burst = true;
    reason = baseline > 0 ? `${shown} 超过基线 ${baseline}${unit} 的 ${p.k} 倍，影响人数 ${affected} ≥ ${p.minAffected}` : `基线为 0，影响人数 ${affected} ≥ ${p.minAffected}`;
  }
  return { burst, mode, rate: mode === "RATE" ? value : null, baseline, baselineSource, affected, participants, reason };
}

export function evaluateBurstWindow(i: { history: OpinionWindow[]; current: OpinionWindow; state: BurstState; params?: BurstParams }): {
  decision: BurstDecision;
  state: BurstState;
  event: BurstEvent;
} {
  const p = i.params ?? DEFAULT_BURST_PARAMS;
  const cur = i.current;
  const history = i.history.filter((w) => w.minuteMs < cur.minuteMs && w.minuteMs >= cur.minuteMs - p.baselineMinutes * 60_000);
  const decision = decideBurstWindow(history, cur, p);
  const s = i.state;
  if (decision.burst) {
    const streak = s.streak + 1;
    const streakStartMs = s.streakStartMs ?? cur.minuteMs;
    if (s.open) {
      const open = { ...s.open, lastBurstMs: cur.minuteMs, peakAffected: Math.max(s.open.peakAffected, cur.affected) };
      // 影响人数翻倍：报一次复查
      if (!open.doubled && cur.affected >= 2 * open.firstAffected) return { decision, state: { streak, streakStartMs, open: { ...open, doubled: true } }, event: "DOUBLED" };
      return { decision, state: { streak, streakStartMs, open }, event: null };
    }
    if (streak >= p.consecutive) {
      const open: OpenIncident = {
        startMs: streakStartMs,
        alertedMs: cur.minuteMs + 60_000,
        lastBurstMs: cur.minuteMs,
        firstAffected: cur.affected,
        peakAffected: cur.affected,
        doubled: false,
      };
      return { decision, state: { streak, streakStartMs, open }, event: "OPEN" };
    }
    return { decision, state: { streak, streakStartMs, open: null }, event: null };
  }
  if (s.open && cur.minuteMs - s.open.lastBurstMs >= p.quietCloseMs) return { decision, state: emptyBurstState(), event: "CLOSE" };
  return { decision, state: { streak: 0, streakStartMs: null, open: s.open }, event: null };
}
