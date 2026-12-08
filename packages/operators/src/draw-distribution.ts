// 出奖分布检验（design.md §工作流③ 概率类投诉：完全不用模型）：纯函数
//   单个用户的几次抽奖证明不了概率对不对，概率配错只能在总体上看出来
//   输入只统计责任链走默认抽奖、规则树接管前按概率抽中的奖品（次数锁、库存走兜底是规则树的正常行为，不算偏离）
//   卡方拟合优度检验：期望值 < 5 的格子先合并；样本不足不下结论

export interface DrawCell {
  awardId: string;
  // 配置概率；之和不必是 1，按比例归一（底座按概率之和成比例装配查找表）
  configuredRate: number;
  drawn: number;
}

export interface DrawDistributionParams {
  // 样本少于这个数不下结论
  minSample: number;
  // 期望值小于这个数的格子合并
  minExpected: number;
  // p 值低于这个数判偏离
  alpha: number;
}

export const DEFAULT_DRAW_DISTRIBUTION: DrawDistributionParams = { minSample: 300, minExpected: 5, alpha: 0.001 };

export type DrawDistributionVerdict = "NORMAL" | "DEVIATED" | "INSUFFICIENT";

export interface DrawDistributionResult {
  verdict: DrawDistributionVerdict;
  sampled: number;
  chiSquare: number | null;
  df: number | null;
  pValue: number | null;
  // 相对偏离最大的奖品：配置概率 vs 实际出奖率
  worst: { awardId: string; configuredRate: number; actualRate: number } | null;
  reason: string;
}

const pct = (x: number) => `${(x * 100).toFixed(x < 0.01 ? 2 : 1)}%`;

// ln Γ(x)，Lanczos 近似（x > 0）
function lnGamma(x: number): number {
  const c = [76.18009172947146, -86.50532032941678, 24.01409824083091, -1.231739572450155, 0.001208650973866179, -0.5395239384953e-5];
  let y = x;
  const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const ci of c) ser += ci / ++y;
  return -tmp + Math.log((Math.sqrt(2 * Math.PI) * ser) / x);
}

// 正则化上不完全伽马函数 Q(a, x) = 1 - P(a, x)：x < a+1 用级数，否则用连分式
function gammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  const gln = lnGamma(a);
  if (x < a + 1) {
    let ap = a;
    let sum = 1 / a;
    let del = sum;
    for (let n = 0; n < 1000; n++) {
      ap += 1;
      del *= x / ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * 1e-15) break;
    }
    return Math.max(0, 1 - sum * Math.exp(-x + a * Math.log(x) - gln));
  }
  const tiny = 1e-300;
  let b = x + 1 - a;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 1000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return Math.min(1, Math.exp(-x + a * Math.log(x) - gln) * h);
}

// 卡方分布的上尾概率 P(X ≥ x)，自由度 df
export function chiSquarePValue(x: number, df: number): number {
  if (x <= 0) return 1;
  return gammaQ(df / 2, x / 2);
}

export function testDrawDistribution(cells: DrawCell[], p: DrawDistributionParams = DEFAULT_DRAW_DISTRIBUTION): DrawDistributionResult {
  const n = cells.reduce((s, c) => s + c.drawn, 0);
  const rateSum = cells.reduce((s, c) => s + Math.max(0, c.configuredRate), 0);
  const empty = { sampled: n, chiSquare: null, df: null, pValue: null, worst: null };

  // 配置概率为 0 的奖品被抽中：概率表和配置对不上，不用检验
  const impossible = cells.find((c) => c.configuredRate <= 0 && c.drawn > 0);
  if (impossible) {
    return {
      ...empty,
      verdict: "DEVIATED",
      worst: { awardId: impossible.awardId, configuredRate: 0, actualRate: n > 0 ? impossible.drawn / n : 0 },
      reason: `奖品 ${impossible.awardId} 配置概率为 0，却被抽中 ${impossible.drawn} 次`,
    };
  }
  if (n < p.minSample || rateSum <= 0) {
    return { ...empty, verdict: "INSUFFICIENT", reason: `样本 ${n} 次，少于 ${p.minSample} 次，不下结论` };
  }

  const rows = cells
    .filter((c) => c.configuredRate > 0)
    .map((c) => ({ awardId: c.awardId, rate: c.configuredRate / rateSum, observed: c.drawn, expected: (n * c.configuredRate) / rateSum }));

  // 相对偏离最大的奖品，只在期望值够大的格子里找（稀有奖品抽中 1 次不算）
  const big = rows.filter((r) => r.expected >= p.minExpected);
  const worstRow = big.reduce<(typeof rows)[number] | null>((w, r) => (!w || Math.abs(r.observed - r.expected) / r.expected > Math.abs(w.observed - w.expected) / w.expected ? r : w), null);
  const worst = worstRow ? { awardId: worstRow.awardId, configuredRate: worstRow.rate, actualRate: worstRow.observed / n } : null;

  // 期望值 < minExpected 的格子并成一格；并完仍不够，就并进期望值最小的大格子
  const merged = big.map((r) => ({ observed: r.observed, expected: r.expected }));
  const small = rows.filter((r) => r.expected < p.minExpected);
  if (small.length) {
    const pool = { observed: small.reduce((s, r) => s + r.observed, 0), expected: small.reduce((s, r) => s + r.expected, 0) };
    if (pool.expected >= p.minExpected) merged.push(pool);
    else if (merged.length) {
      const target = merged.reduce((m, r) => (r.expected < m.expected ? r : m));
      target.observed += pool.observed;
      target.expected += pool.expected;
    }
  }
  if (merged.length < 2) {
    return { ...empty, worst, verdict: "INSUFFICIENT", reason: `合并期望值 < ${p.minExpected} 的奖品后只剩 ${merged.length} 格，无法检验` };
  }

  const chiSquare = merged.reduce((s, r) => s + (r.observed - r.expected) ** 2 / r.expected, 0);
  const df = merged.length - 1;
  const pValue = chiSquarePValue(chiSquare, df);
  const detail = worst ? `偏离最大的是奖品 ${worst.awardId}：配置 ${pct(worst.configuredRate)}，实际 ${pct(worst.actualRate)}` : "";
  const head = `样本 ${n} 次，χ²=${chiSquare.toFixed(1)}，自由度 ${df}，p=${pValue < 1e-4 ? pValue.toExponential(1) : pValue.toFixed(4)}`;
  if (pValue < p.alpha) {
    return { verdict: "DEVIATED", sampled: n, chiSquare, df, pValue, worst, reason: `出奖分布偏离配置（${head}）；${detail}` };
  }
  return { verdict: "NORMAL", sampled: n, chiSquare, df, pValue, worst, reason: `出奖分布和配置一致（${head}）` };
}
