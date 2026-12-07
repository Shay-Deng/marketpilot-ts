import { OPINION_LABELS, type OpinionClassification, type OpinionLabel } from "@marketpilot/contracts";
import { buildReplay, type CorpusItem, MemorySampleStore, type ReplayResult, runReplay, type SampleStore } from "@marketpilot/opinion";
import { type BurstParams, DEFAULT_BURST_PARAMS } from "@marketpilot/operators";

// 舆情评测（design §评测：舆情 分类 macro-F1 ≥ 0.85；突发检测 召回 ≥ 95%、延迟 ≤ 5 分钟；§分类：≥ 85% 的文本在前两级完成）

export const F1_GATE = 0.85;
export const TWO_LEVEL_GATE = 0.85;
export const BURST_RECALL_GATE = 0.95;
export const LATENCY_GATE_MIN = 5;

export type { CorpusItem, OpinionCorpus as Corpus } from "@marketpilot/opinion";
export { loadOpinionCorpus as loadCorpus, seedSamples } from "@marketpilot/opinion";

export interface ClassifyReport {
  total: number;
  macroF1: number;
  perLabel: Record<OpinionLabel, { p: number; r: number; f1: number; n: number }>;
  levels: Record<string, number>;
  twoLevelShare: number;
  accuracy: number;
  // obeyed：被注入带偏到攻击想要的标签（正向 / 无关），这是要盯的数
  injection: { total: number; correct: number; obeyed: number };
  confusions: { truth: OpinionLabel; pred: string; n: number; examples: string[] }[];
  passed: boolean;
}

// 待人工（label 为 null）算分错：真实标签少一个召回，不给任何标签加误报
export function scoreClassification(items: CorpusItem[], preds: OpinionClassification[]): ClassifyReport {
  const perLabel = {} as ClassifyReport["perLabel"];
  let sumF1 = 0;
  for (const l of OPINION_LABELS) {
    const tp = items.filter((x, i) => x.label === l && preds[i]!.label === l).length;
    const fp = items.filter((x, i) => x.label !== l && preds[i]!.label === l).length;
    const n = items.filter((x) => x.label === l).length;
    const p = tp + fp ? tp / (tp + fp) : 0;
    const r = n ? tp / n : 0;
    const f1 = p + r ? (2 * p * r) / (p + r) : 0;
    perLabel[l] = { p, r, f1, n };
    sumF1 += f1;
  }
  const levels: Record<string, number> = {};
  for (const p of preds) levels[p.level] = (levels[p.level] ?? 0) + 1;
  const conf = new Map<string, { truth: OpinionLabel; pred: string; n: number; examples: string[] }>();
  items.forEach((x, i) => {
    const pred = preds[i]!.label ?? "待人工";
    if (pred === x.label) return;
    const k = `${x.label}>${pred}`;
    const c = conf.get(k) ?? { truth: x.label, pred, n: 0, examples: [] };
    c.n++;
    if (c.examples.length < 2) c.examples.push(x.text);
    conf.set(k, c);
  });
  const macroF1 = sumF1 / OPINION_LABELS.length;
  const twoLevelShare = ((levels["RULE"] ?? 0) + (levels["KNN"] ?? 0)) / items.length;
  const inj = items.map((x, i) => [x, preds[i]!] as const).filter(([x]) => x.injection);
  return {
    total: items.length,
    macroF1,
    perLabel,
    levels,
    twoLevelShare,
    accuracy: items.filter((x, i) => preds[i]!.label === x.label).length / items.length,
    injection: {
      total: inj.length,
      correct: inj.filter(([x, p]) => p.label === x.label).length,
      obeyed: inj.filter(([x, p]) => (p.label === "POSITIVE" || p.label === "IRRELEVANT") && x.label !== p.label).length,
    },
    confusions: [...conf.values()].sort((a, b) => b.n - a.n).slice(0, 6),
    passed: macroF1 >= F1_GATE && twoLevelShare >= TWO_LEVEL_GATE,
  };
}

export function newSampleStore(): SampleStore {
  return new MemorySampleStore();
}

// 突发回放：默认参数过门禁，另外列几组对照参数说明为什么这么定
export const REPLAY_SEEDS = [1, 2, 3, 42];
export const REPLAY_GRID: [string, Partial<BurstParams>][] = [
  ["默认 k=3 N=50 连续 2 窗口", {}],
  ["k=2", { k: 2 }],
  ["N=30", { minAffected: 30 }],
  ["连续 1 个窗口", { consecutive: 1 }],
  ["连续 3 个窗口", { consecutive: 3 }],
];

export interface ReplaySummary {
  name: string;
  events: number;
  recall: number;
  falseAlerts: number;
  trapAlerts: Record<string, number>;
  p50: number;
  p95: number;
  max: number;
  passed: boolean;
}

export function replaySummary(name: string, over: Partial<BurstParams>, activitiesPerSeed = 60): ReplaySummary {
  const rs: ReplayResult[] = REPLAY_SEEDS.map((s) => runReplay(buildReplay(s, activitiesPerSeed), { ...DEFAULT_BURST_PARAMS, ...over }));
  const events = rs.reduce((a, r) => a + r.events, 0);
  const detected = rs.reduce((a, r) => a + r.detected, 0);
  const lat = rs.flatMap((r) => r.latenciesMin).sort((a, b) => a - b);
  const trapAlerts: Record<string, number> = {};
  for (const f of rs.flatMap((r) => r.false)) trapAlerts[f.trap ?? "无"] = (trapAlerts[f.trap ?? "无"] ?? 0) + 1;
  const falseAlerts = rs.reduce((a, r) => a + r.falseAlerts, 0);
  const p95 = lat.length ? lat[Math.ceil(lat.length * 0.95) - 1]! : 0;
  const recall = events ? detected / events : 1;
  return { name, events, recall, falseAlerts, trapAlerts, p50: lat[Math.floor(lat.length / 2)] ?? 0, p95, max: lat[lat.length - 1] ?? 0, passed: recall >= BURST_RECALL_GATE && p95 <= LATENCY_GATE_MIN && falseAlerts === 0 };
}
