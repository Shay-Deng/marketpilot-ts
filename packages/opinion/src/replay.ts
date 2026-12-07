import { type BurstParams, DEFAULT_BURST_PARAMS, type BurstState, emptyBurstState, evaluateBurstWindow, type OpinionWindow } from "@marketpilot/operators";
import { type Rng, seededRng } from "./textgen.js";

// 突发检测的仿真回放（design §识别：参数用仿真回放按召回 ≥ 95%、告警延迟 ≤ 5 分钟调定；§评测 舆情 突发检测）
// 每个活动造一条按分钟的 (参与人数, 某标签影响人数) 序列，注入带标准答案的事件和干扰：
//   真事件：峰值每分钟期望影响人数在 N 的 1.0～3 倍之间（且至少是基线的 5 倍），持续 3～40 分钟，前 1～4 分钟线性爬坡
//   干扰：大促零点（参与人数和投诉同涨 10 倍）、小基数（几个人的波动）、单分钟尖刺（刷屏，只持续 1 分钟）、活动刚开始

export interface ReplayEvent {
  startMs: number;
  endMs: number;
  kind: "REAL";
}

export interface ReplayActivity {
  id: string;
  windows: OpinionWindow[];
  events: ReplayEvent[];
  traps: { kind: "PROMO" | "SMALL" | "SPIKE"; startMs: number; endMs: number }[];
}

const M = 60_000;

function poisson(rng: Rng, lambda: number): number {
  // 大均值用正态近似
  if (lambda > 50) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss(rng)));
  const l = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rng();
  } while (p > l);
  return k - 1;
}

function gauss(rng: Rng): number {
  return Math.sqrt(-2 * Math.log(rng() || 1e-9)) * Math.cos(2 * Math.PI * rng());
}

export function buildReplay(seed: number, activities = 40, minutes = 360): ReplayActivity[] {
  const rng = seededRng(seed);
  const out: ReplayActivity[] = [];
  for (let a = 0; a < activities; a++) {
    const t0 = 1_800_000_000_000 + a * 10 * 86_400_000;
    // 参与人数：每分钟 3000～20000 人，带慢变化；投诉基线 0.5～3‰
    const base = 3000 + rng() * 17000;
    const r0 = 0.5 + rng() * 2.5;
    const events: ReplayEvent[] = [];
    const traps: ReplayActivity["traps"] = [];
    // 每个活动 1～2 个真事件；四分之一的活动事件在开场 60 分钟内（走默认基线）
    const nEvents = 1 + (rng() < 0.4 ? 1 : 0);
    for (let e = 0; e < nEvents; e++) {
      const early = e === 0 && rng() < 0.25;
      const start = early ? 15 + Math.floor(rng() * 40) : 80 + Math.floor(rng() * (minutes - 140));
      const dur = 3 + Math.floor(rng() * 38);
      if (events.some((x) => Math.abs(x.startMs - (t0 + start * M)) < 90 * M)) continue;
      events.push({ startMs: t0 + start * M, endMs: t0 + (start + dur) * M, kind: "REAL" });
    }
    // 大促零点：参与人数和投诉同涨 10 倍，持续 20 分钟
    if (rng() < 0.5) {
      const s = 70 + Math.floor(rng() * (minutes - 100));
      if (!events.some((x) => Math.abs(x.startMs - (t0 + s * M)) < 60 * M)) traps.push({ kind: "PROMO", startMs: t0 + s * M, endMs: t0 + (s + 20) * M });
    }
    // 小基数：一个参与人数很少的时段（每分钟 200 人），投诉翻 4 倍也只有几个人
    if (rng() < 0.5) {
      const s = 70 + Math.floor(rng() * (minutes - 100));
      if (![...events, ...traps].some((x) => Math.abs(x.startMs - (t0 + s * M)) < 60 * M)) traps.push({ kind: "SMALL", startMs: t0 + s * M, endMs: t0 + (s + 15) * M });
    }
    // 事件按定义要"人数够"：峰值每分钟期望影响人数在 N 的 1.0～3 倍，且影响率至少是基线的 5 倍
    // 单分钟尖刺：一分钟里 1.5N 人刷屏，下一分钟就回落（连续 2 个窗口的理由）
    if (rng() < 0.5) {
      const s = 70 + Math.floor(rng() * (minutes - 100));
      if (![...events, ...traps].some((x) => Math.abs(x.startMs - (t0 + s * M)) < 60 * M)) traps.push({ kind: "SPIKE", startMs: t0 + s * M, endMs: t0 + (s + 1) * M });
    }
    const N = DEFAULT_BURST_PARAMS.minAffected;
    const shape = events.map(() => ({ peak: N * (1 + rng() * 2), ramp: 1 + Math.floor(rng() * 4) }));
    const windows: OpinionWindow[] = [];
    for (let m = 0; m < minutes; m++) {
      const at = t0 + m * M;
      let participants = base * (1 + 0.3 * Math.sin((2 * Math.PI * m) / 240));
      let rate = r0;
      for (const t of traps) {
        if (at >= t.startMs && at < t.endMs) {
          if (t.kind === "PROMO") participants *= 10;
          else if (t.kind === "SMALL") {
            participants = 200;
            rate = r0 * 4;
          }
        }
      }
      const p = Math.round(participants * (1 + 0.05 * gauss(rng)));
      let expected = (p * rate) / 1000;
      if (traps.some((t) => t.kind === "SPIKE" && at === t.startMs)) expected = Math.max(expected * 5, N * 1.5);
      events.forEach((e, i) => {
        if (at < e.startMs || at >= e.endMs) return;
        const k = (at - e.startMs) / M;
        const { peak, ramp } = shape[i]!;
        // 爬坡：第 k 分钟到峰值的 (k+1)/ramp
        const target = Math.max(peak, expected * 5) * Math.min(1, (k + 1) / ramp);
        expected = Math.max(expected, target);
      });
      windows.push({ minuteMs: at, participants: p, affected: Math.min(p, poisson(rng, expected)) });
    }
    out.push({ id: `A${a}`, windows, events, traps });
  }
  return out;
}

export interface ReplayResult {
  events: number;
  detected: number;
  recall: number;
  falseAlerts: number;
  // 每个检出事件：从事件开始到告警（窗口结束 + 检测宽限）的分钟数
  latenciesMin: number[];
  p95LatencyMin: number;
  maxLatencyMin: number;
  missed: { activity: string; startMs: number; durationMin: number }[];
  false: { activity: string; atMs: number; trap: string | null }[];
}

// graceMs：窗口结束后等多久再算（实时链路里是 5 秒宽限 + 检测轮询间隔）
export function runReplay(acts: ReplayActivity[], params: BurstParams = DEFAULT_BURST_PARAMS, graceMs = 15_000): ReplayResult {
  let events = 0;
  let detected = 0;
  const lat: number[] = [];
  const missed: ReplayResult["missed"] = [];
  const falses: ReplayResult["false"] = [];
  for (const a of acts) {
    let state: BurstState = emptyBurstState();
    const opens: { startMs: number; alertMs: number }[] = [];
    for (let i = 0; i < a.windows.length; i++) {
      const r = evaluateBurstWindow({ history: a.windows.slice(Math.max(0, i - params.baselineMinutes), i), current: a.windows[i]!, state, params });
      state = r.state;
      if (r.event === "OPEN") opens.push({ startMs: r.state.open!.startMs, alertMs: r.state.open!.alertedMs + graceMs });
    }
    const used = new Set<number>();
    for (const e of a.events) {
      events++;
      const k = opens.findIndex((o, idx) => !used.has(idx) && o.alertMs >= e.startMs && o.startMs <= e.endMs + 5 * M);
      if (k >= 0) {
        used.add(k);
        detected++;
        lat.push((opens[k]!.alertMs - e.startMs) / M);
      } else missed.push({ activity: a.id, startMs: e.startMs, durationMin: (e.endMs - e.startMs) / M });
    }
    opens.forEach((o, idx) => {
      if (used.has(idx)) return;
      const trap = a.traps.find((t) => o.startMs >= t.startMs - 2 * M && o.startMs <= t.endMs);
      falses.push({ activity: a.id, atMs: o.startMs, trap: trap?.kind ?? null });
    });
  }
  const sorted = [...lat].sort((x, y) => x - y);
  return {
    events,
    detected,
    recall: events ? detected / events : 1,
    falseAlerts: falses.length,
    latenciesMin: lat,
    p95LatencyMin: sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]! : 0,
    maxLatencyMin: sorted.length ? sorted[sorted.length - 1]! : 0,
    missed,
    false: falses,
  };
}
