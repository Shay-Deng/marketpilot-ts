import type { CostRangeFen } from "@marketpilot/contracts";

// 成本模拟第二段（design.md §Agent① 流程 5；plan-phase2.md M10）
// 第一段（adapter 里按底座语义逐次模拟）给出每次抽奖落到哪一类结果的比例；
// 这里按预计总抽奖次数做多项抽样，库存封顶，重复很多次，得到活动总成本的分布

// 一次抽奖的结果类别
export interface OutcomeCategory {
  // 每次抽奖落到这一类的比例
  share: number;
  // 库存充足时最终拿到的奖品；规则树配错拿不到奖品时为 null
  finalAwardId: number | null;
  // 扣了哪个奖品的库存；没扣为 null（权重档位、兜底）
  deductedAwardId: number | null;
  // 这个奖品库存不足时最终拿到的奖品（沿规则树库存节点的 ALLOW 分支）
  stockOutAwardId: number | null;
}

export interface CostDistributionInput {
  categories: OutcomeCategory[];
  totalDraws: number;
  stocks: Map<number, number>;
  costs: Map<number, CostRangeFen>;
  replicates: number;
  seed: number;
}

export interface CostDistribution {
  // 每次重复抽样的总成本（分），从小到大
  samples: number[];
  expected: number;
  p50: number;
  p95: number;
  max: number;
  // 每个奖品平均发出多少份
  issuedMean: Map<number, number>;
  // 每个奖品库存被抽完的比例
  stockOutProbability: Map<number, number>;
}

// mulberry32：小而快的确定性随机数，同一个种子结果可复现
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 最近秩分位数：sorted 必须已从小到大排好
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

function gaussian(rng: () => number): number {
  // Box-Muller；1 - rng() 避开 log(0)
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

// 二项抽样：期望小时用泊松逆变换，n 小时逐个抽，其余用正态近似
function binomial(n: number, p: number, rng: () => number): number {
  if (n <= 0 || p <= 0) return 0;
  if (p >= 1) return n;
  const mean = n * p;
  if (n <= 50) {
    let k = 0;
    for (let i = 0; i < n; i++) if (rng() < p) k++;
    return k;
  }
  if (mean < 30) {
    const limit = Math.exp(-mean);
    let k = 0;
    let prod = rng();
    while (prod > limit) {
      k++;
      prod *= rng();
    }
    return Math.min(k, n);
  }
  const k = Math.round(mean + Math.sqrt(mean * (1 - p)) * gaussian(rng));
  return Math.min(n, Math.max(0, k));
}

// 多项抽样：依次按条件二项抽。比例小的先抽，稀有结果走精确的泊松分支，不被正态近似抹掉
function multinomial(n: number, shares: number[], rng: () => number): number[] {
  const out = new Array<number>(shares.length).fill(0);
  const order = shares.map((_, i) => i).sort((a, b) => shares[a]! - shares[b]!);
  let remaining = n;
  let rest = shares.reduce((s, x) => s + x, 0);
  for (const i of order) {
    const s = shares[i]!;
    const k = rest > 0 ? binomial(remaining, Math.min(1, s / rest), rng) : 0;
    out[i] = k;
    remaining -= k;
    rest -= s;
  }
  return out;
}

// m 份成本在区间内均匀的奖品，总成本抽样
function costOf(m: number, c: CostRangeFen | undefined, rng: () => number): number {
  if (!c || m <= 0) return 0;
  if (c.minFen === c.maxFen) return m * c.minFen;
  const width = c.maxFen - c.minFen + 1;
  if (m < 30) {
    let total = 0;
    for (let i = 0; i < m; i++) total += c.minFen + Math.floor(rng() * width);
    return total;
  }
  const mean = (m * (c.minFen + c.maxFen)) / 2;
  const sd = Math.sqrt((m * (width * width - 1)) / 12);
  return Math.max(m * c.minFen, Math.min(m * c.maxFen, Math.round(mean + sd * gaussian(rng))));
}

export function simulateCostDistribution(input: CostDistributionInput): CostDistribution {
  const rng = createRng(input.seed);
  const cats = input.categories;
  const shares = cats.map((c) => c.share);
  const issuedSum = new Map<number, number>();
  const stockOutCount = new Map<number, number>();
  const samples: number[] = [];

  for (let r = 0; r < input.replicates; r++) {
    const counts = multinomial(input.totalDraws, shares, rng);
    const issued = new Map<number, number>();
    const add = (id: number | null, k: number) => {
      if (id !== null && k > 0) issued.set(id, (issued.get(id) ?? 0) + k);
    };

    // 按被扣库存的奖品汇总需求；超出库存的部分按比例改走库存不足的去向
    const demand = new Map<number, number>();
    cats.forEach((c, i) => {
      if (c.deductedAwardId !== null) demand.set(c.deductedAwardId, (demand.get(c.deductedAwardId) ?? 0) + counts[i]!);
    });
    const moved = new Map<number, number>();
    for (const [id, d] of demand) {
      const stock = input.stocks.get(id) ?? Infinity;
      if (d > stock) {
        moved.set(id, d - stock);
        stockOutCount.set(id, (stockOutCount.get(id) ?? 0) + 1);
      }
    }
    const movedLeft = new Map(moved);
    cats.forEach((c, i) => {
      const k = counts[i]!;
      const id = c.deductedAwardId;
      if (id === null || !moved.has(id)) {
        add(c.finalAwardId, k);
        return;
      }
      // 这一类按它占该奖品需求的比例分摊超出部分；最后一类兜住取整误差
      const share = Math.min(movedLeft.get(id)!, Math.round((k / demand.get(id)!) * moved.get(id)!));
      const isLast = !cats.some((o, j) => j > i && o.deductedAwardId === id);
      const out = isLast ? Math.min(k, movedLeft.get(id)!) : share;
      movedLeft.set(id, movedLeft.get(id)! - out);
      add(c.finalAwardId, k - out);
      add(c.stockOutAwardId, out);
    });

    let total = 0;
    for (const [id, m] of issued) {
      total += costOf(m, input.costs.get(id), rng);
      issuedSum.set(id, (issuedSum.get(id) ?? 0) + m);
    }
    samples.push(total);
  }

  samples.sort((a, b) => a - b);
  const n = input.replicates;
  return {
    samples,
    expected: samples.reduce((s, x) => s + x, 0) / n,
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    max: samples[samples.length - 1] ?? 0,
    issuedMean: new Map([...issuedSum].map(([id, s]) => [id, s / n])),
    stockOutProbability: new Map(stockedAwardIds(cats).map((id) => [id, (stockOutCount.get(id) ?? 0) / n])),
  };
}

// 所有会扣库存的奖品（去重）
function stockedAwardIds(cats: OutcomeCategory[]): number[] {
  return [...new Set(cats.flatMap((c) => (c.deductedAwardId === null ? [] : [c.deductedAwardId])))];
}
