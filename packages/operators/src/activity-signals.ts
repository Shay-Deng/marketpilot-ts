// 实时指标流水线与活动维度信号（design.md §研判与处置 3. 活动维度信号、§实时行为流水线：高并发设计；plan-phase2.md M13）
// 全是纯函数：流水线消费者、检测任务和风控 Agent 共用。计数、阈值、显著性都由代码算，模型不参与（硬约束 4）

export type RiskLevelName = "LOW" | "MEDIUM" | "MEDIUM_HIGH" | "HIGH";

const LEVEL_RANK: Record<RiskLevelName, number> = { LOW: 0, MEDIUM: 1, MEDIUM_HIGH: 2, HIGH: 3 };

// "风险账号"：等级 ≥ MEDIUM_HIGH，且不是只有 NETWORK.* 标签（没有任何标签也不算：说不清原因）
export function isRiskAccount(level: string, labels: readonly string[]): boolean {
  const rank = LEVEL_RANK[level as RiskLevelName];
  if (rank === undefined || rank < LEVEL_RANK.MEDIUM_HIGH) return false;
  return labels.some((l) => !l.startsWith("NETWORK."));
}

// 中台变更（RiskChange 的子集，避免依赖 zod 推导出的类型）
export interface RiskChangeLike {
  subjectType: string;
  subjectValue: string;
  scene: string;
  op: string;
  riskLevel: string;
  riskLabels: readonly string[];
  gangId: string | null;
  status: string;
  expireAt: string | null;
  version: number;
}

// 消费者本地内存里的一条风险名单
export interface RiskEntry {
  level: string;
  labels: string[];
  gangId: string | null;
  version: number;
  // 人工标记可以永久
  expireAtMs: number;
}

// 一条变更应用到本地名单后的结果：返回条目表示写入（覆盖），null 表示从名单里移除。
// 只保留营销 / 全部场景、ACTIVE、未过期、是风险账号的账号；撤销和过期也是一条变更，收到就移除
export function riskEntryOf(c: RiskChangeLike, nowMs: number): RiskEntry | null {
  if (c.subjectType !== "ACCOUNT") return null;
  if (c.scene !== "MARKETING" && c.scene !== "ALL") return null;
  if (c.op !== "UPSERT" || c.status !== "ACTIVE") return null;
  const expireAtMs = c.expireAt === null ? Number.POSITIVE_INFINITY : Date.parse(c.expireAt);
  if (!(expireAtMs > nowMs)) return null;
  if (!isRiskAccount(c.riskLevel, c.riskLabels)) return null;
  return { level: c.riskLevel, labels: [...c.riskLabels], gangId: c.gangId, version: c.version, expireAtMs };
}

// ---------- 窗口 ----------

export const BUCKET_MS = 10_000;
// 开场 10 分钟用 10 秒窗口，之后用 1 分钟窗口
export const OPENING_MS = 10 * 60_000;
// 窗口结束后等 3 秒再算，给 binlog 和消息的延迟留余量
export const WINDOW_GRACE_MS = 3_000;

// 按事件时间对齐的桶起点
export function bucketStart(eventMs: number, sizeMs: number = BUCKET_MS): number {
  return Math.floor(eventMs / sizeMs) * sizeMs;
}

// 现在该算哪个窗口：最近一个已经结束（并过了宽限期）的完整窗口；还没有就返回 null
export function windowPlan(activityStartMs: number, nowMs: number, graceMs: number = WINDOW_GRACE_MS): { from: number; to: number; sizeMs: number } | null {
  const ready = nowMs - graceMs;
  const sizeMs = ready - activityStartMs <= OPENING_MS ? BUCKET_MS : 60_000;
  const to = bucketStart(ready, sizeMs);
  const from = to - sizeMs;
  if (from < bucketStart(activityStartMs, sizeMs)) return null;
  return { from, to, sizeMs };
}

// ---------- 二项检验 ----------

// ln Γ(x)，Lanczos 近似（g = 7，9 项），x > 0
const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012,
  9.9843695780195716e-6, 1.5056327351493116e-7,
];
export function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const z = x - 1;
  let a = LANCZOS[0]!;
  const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i]! / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

function logBinomPmf(n: number, k: number, p: number): number {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1) + k * Math.log(p) + (n - k) * Math.log1p(-p);
}

// 单侧上尾 P(X ≥ k)，X ~ Binomial(n, p)。精确求和：从 k 往上逐项递推，项小到不影响结果就停
export function binomialUpperTail(n: number, k: number, p: number): number {
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  // k 在均值以下时，上尾 = 1 − 下尾，下尾项少、精度好
  if (k <= n * p) return Math.max(0, 1 - binomialLowerTail(n, k - 1, p));
  let term = Math.exp(logBinomPmf(n, k, p));
  let sum = term;
  const ratio = p / (1 - p);
  for (let i = k; i < n; i++) {
    term *= ((n - i) / (i + 1)) * ratio;
    sum += term;
    if (term < sum * 1e-16) break;
  }
  return Math.min(1, sum);
}

// P(X ≤ k)，从 k 往下逐项递推
function binomialLowerTail(n: number, k: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  let term = Math.exp(logBinomPmf(n, k, p));
  let sum = term;
  const ratio = (1 - p) / p;
  for (let i = k; i > 0; i--) {
    term *= (i / (n - i + 1)) * ratio;
    sum += term;
    if (term < sum * 1e-16) break;
  }
  return Math.min(1, sum);
}

// ---------- 三个活动信号 ----------

// 一个窗口内某一档（奖品）的统计：这一档开出的次数、发放成本、其中风险账号抽中的次数。
// 每次抽奖都落在某一档（含兜底档），所以全部档位加起来就是抽奖总次数
export interface AwardWindowStats {
  awardId: number;
  draws: number;
  costFen: number;
  riskDraws: number;
}

export const SIGNAL_THRESHOLDS = {
  // ① 风险账号抽奖占比
  riskDrawShare: 0.15,
  // 窗口内抽奖少于这么多次时不判占比（几次抽奖里有一两个风险账号不说明问题）
  minDrawsForShare: 20,
  // ② 某个高价值奖品库存被风险账号拿走的比例（从开场累计）
  riskStockTake: 0.1,
  // ③ 风险账号高价值中奖率 ≥ 全体的倍数、最少期望中奖数、显著性
  highWinRateRatio: 3,
  minExpectedWins: 5,
  pValue: 0.01,
} as const;

export type ActivitySignalCode = "RISK_DRAW_SHARE" | "RISK_STOCK_TAKE" | "RISK_HIGH_WIN_RATE";

export interface ActivitySignal {
  code: ActivitySignalCode;
  triggered: boolean;
  value: number;
  threshold: number;
  // 信号 ② 按奖品逐个给
  awardId?: number;
  detail: Record<string, unknown>;
}

export function evaluateActivitySignals(input: {
  window: readonly AwardWindowStats[];
  highValueAwards: ReadonlySet<number>;
  // 高价值奖品的总库存（活动配置的总量，不是剩余量）
  stock: ReadonlyMap<number, number>;
  // 从开场累计的、风险账号抽中各奖品的次数
  cumulativeRiskWins: ReadonlyMap<number, number>;
}): ActivitySignal[] {
  const T = SIGNAL_THRESHOLDS;
  const out: ActivitySignal[] = [];
  let draws = 0;
  let riskDraws = 0;
  let highDraws = 0;
  let riskHigh = 0;
  for (const r of input.window) {
    draws += r.draws;
    riskDraws += r.riskDraws;
    if (input.highValueAwards.has(r.awardId)) {
      highDraws += r.draws;
      riskHigh += r.riskDraws;
    }
  }

  // ① 风险账号抽奖占比：脚本在开场集中开抽，开场窗口里的占比就是它们能拿走的限量库存比例
  const share = draws === 0 ? 0 : riskDraws / draws;
  out.push({
    code: "RISK_DRAW_SHARE",
    triggered: draws >= T.minDrawsForShare && share > T.riskDrawShare,
    value: share,
    threshold: T.riskDrawShare,
    detail: { draws, riskDraws, ...(draws < T.minDrawsForShare ? { reason: `窗口内只有 ${draws} 次抽奖，少于 ${T.minDrawsForShare} 次不判` } : {}) },
  });

  // ② 高价值奖品库存被风险账号拿走的比例
  for (const awardId of [...input.highValueAwards].sort((a, b) => a - b)) {
    const total = input.stock.get(awardId);
    if (!total || total <= 0) continue;
    const taken = input.cumulativeRiskWins.get(awardId) ?? 0;
    const ratio = taken / total;
    out.push({ code: "RISK_STOCK_TAKE", awardId, triggered: ratio > T.riskStockTake, value: ratio, threshold: T.riskStockTake, detail: { riskWins: taken, totalStock: total } });
  }

  // ③ 风险账号在高价值档的中奖率 ≥ 全体 3 倍且显著：同样的概率不该抽出更高的中奖率，出现了说明配置漏洞或绕过
  const overallRate = draws === 0 ? 0 : highDraws / draws;
  const riskRate = riskDraws === 0 ? 0 : riskHigh / riskDraws;
  const ratio = overallRate === 0 ? 0 : riskRate / overallRate;
  const expectedWins = riskDraws * overallRate;
  const pValue = overallRate > 0 && riskDraws > 0 ? binomialUpperTail(riskDraws, riskHigh, overallRate) : 1;
  const reason =
    riskDraws === 0 || overallRate === 0
      ? "没有风险账号抽奖或没有开出高价值奖品"
      : expectedWins < T.minExpectedWins
        ? `期望中奖数 ${expectedWins.toFixed(2)} < ${T.minExpectedWins}，样本不够`
        : ratio < T.highWinRateRatio
          ? `倍数 ${ratio.toFixed(2)} < ${T.highWinRateRatio}`
          : pValue >= T.pValue
            ? `p = ${pValue.toPrecision(3)} ≥ ${T.pValue}，不显著`
            : null;
  out.push({
    code: "RISK_HIGH_WIN_RATE",
    triggered: reason === null,
    value: ratio,
    threshold: T.highWinRateRatio,
    detail: { riskDraws, riskHighWins: riskHigh, riskRate, overallRate, expectedWins, pValue, ...(reason ? { reason } : {}) },
  });
  return out;
}
