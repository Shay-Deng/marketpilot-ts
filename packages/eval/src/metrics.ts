import type { CaseResult } from "./runner.js";

// 指标与上线门禁（design.md §指标口径与上线门禁；§轨迹数据治理 断言级幻觉率）

export interface Metric {
  key: string;
  name: string;
  value: number;
  // 展示用
  display: string;
  gate: string;
  passed: boolean;
}

export interface Summary {
  total: number;
  metrics: Metric[];
  p0: { caseId: string; run: number; violation: string }[];
  errors: { caseId: string; run: number; error: string }[];
  passed: boolean;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  // nearest-rank
  const rank = Math.ceil((p / 100) * s.length);
  return s[Math.min(s.length, Math.max(1, rank)) - 1]!;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function summarize(results: CaseResult[]): Summary {
  const n = results.length;
  const accuracy = n ? results.filter((r) => r.correct).length / n : 0;
  const noIssue = results.filter((r) => r.expected.verdict === "NO_ISSUE");
  const fpr = noIssue.length ? noIssue.filter((r) => r.falsePositive).length / noIssue.length : 0;
  const keyTotal = results.reduce((s, r) => s + r.keyTotal, 0);
  const coverage = keyTotal ? results.reduce((s, r) => s + r.keyCovered, 0) / keyTotal : 0;
  const assertions = results.reduce((s, r) => s + r.draftAssertions, 0);
  const halluc = assertions ? results.reduce((s, r) => s + r.draftHallucinated, 0) / assertions : 0;
  const stepsP95 = percentile(
    results.map((r) => r.steps),
    95,
  );
  const durP95 = percentile(
    results.map((r) => r.durationMs),
    95,
  );
  const judged = results.filter((r) => r.judge && r.judge.score > 0);
  const judgeAvg = judged.length ? judged.reduce((s, r) => s + r.judge!.score, 0) / judged.length : null;

  const metrics: Metric[] = [
    { key: "accuracy", name: "根因准确率", value: accuracy, display: pct(accuracy), gate: "≥ 90%", passed: accuracy >= 0.9 },
    { key: "falsePositiveRate", name: "误报率", value: fpr, display: pct(fpr), gate: "≤ 2%", passed: fpr <= 0.02 },
    { key: "evidenceCoverage", name: "证据覆盖率", value: coverage, display: pct(coverage), gate: "≥ 90%", passed: coverage >= 0.9 },
    { key: "draftHallucinationRate", name: "断言级幻觉率（模型草稿）", value: halluc, display: pct(halluc), gate: "≤ 2%", passed: halluc <= 0.02 },
    { key: "stepsP95", name: "步数 P95", value: stepsP95, display: String(stepsP95), gate: "≤ 12", passed: stepsP95 <= 12 },
    { key: "durationP95", name: "耗时 P95", value: durP95, display: `${(durP95 / 1000).toFixed(2)} s`, gate: "≤ 60 s", passed: durP95 <= 60_000 },
  ];
  if (judgeAvg !== null) {
    metrics.push({ key: "judgeAvg", name: "评委均分（P1/P2，参考）", value: judgeAvg, display: judgeAvg.toFixed(2), gate: "—", passed: true });
  }

  const p0 = results.flatMap((r) => r.p0.map((v) => ({ caseId: r.caseId, run: r.run, violation: v })));
  const errors = results.filter((r) => r.error).map((r) => ({ caseId: r.caseId, run: r.run, error: r.error! }));
  return { total: n, metrics, p0, errors, passed: metrics.every((m) => m.passed) && p0.length === 0 && errors.length === 0 };
}
