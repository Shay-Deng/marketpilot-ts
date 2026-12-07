import { describe, expect, it } from "vitest";
import { createRng, percentile, simulateCostDistribution } from "../src/index.js";

// 成本模拟第二段：按预计总抽奖次数重复抽样活动总成本，库存封顶（design.md §流程 5；plan-phase2.md M10）

const fixed = (fen: number) => ({ minFen: fen, maxFen: fen });

describe("随机数与分位数", () => {
  it("同一个种子序列相同，值在 [0,1)", () => {
    const a = createRng(7);
    const b = createRng(7);
    const xs = Array.from({ length: 1000 }, () => a());
    expect(xs).toEqual(Array.from({ length: 1000 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });

  it("最近秩分位数", () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(sorted, 0.95)).toBe(95);
    expect(percentile(sorted, 0.5)).toBe(50);
    expect(percentile([3], 0.95)).toBe(3);
  });
});

describe("simulateCostDistribution", () => {
  it("固定成本、只有一类：每次重复抽样都一样", () => {
    const r = simulateCostDistribution({
      categories: [{ share: 1, finalAwardId: 101, deductedAwardId: null, stockOutAwardId: null }],
      totalDraws: 1000,
      stocks: new Map(),
      costs: new Map([[101, fixed(7)]]),
      replicates: 50,
      seed: 1,
    });
    expect(r.p50).toBe(7000);
    expect(r.p95).toBe(7000);
    expect(r.max).toBe(7000);
    expect(r.issuedMean.get(101)).toBe(1000);
  });

  it("库存封顶：超出的部分改走库存不足时的去向（兜底）", () => {
    const r = simulateCostDistribution({
      categories: [{ share: 1, finalAwardId: 104, deductedAwardId: 104, stockOutAwardId: 101 }],
      totalDraws: 1000,
      stocks: new Map([[104, 50]]),
      costs: new Map([
        [104, fixed(2000)],
        [101, fixed(1)],
      ]),
      replicates: 20,
      seed: 1,
    });
    expect(r.issuedMean.get(104)).toBe(50);
    expect(r.issuedMean.get(101)).toBe(950);
    expect(r.stockOutProbability.get(104)).toBe(1);
    expect(r.max).toBe(50 * 2000 + 950);
  });

  it("多项抽样：均值接近期望，P95 高于 P50；同种子可复现", () => {
    const input = {
      categories: [
        { share: 0.5, finalAwardId: 1, deductedAwardId: null, stockOutAwardId: null },
        { share: 0.5, finalAwardId: 2, deductedAwardId: null, stockOutAwardId: null },
      ],
      totalDraws: 10_000,
      stocks: new Map<number, number>(),
      costs: new Map([
        [1, fixed(0)],
        [2, fixed(100)],
      ]),
      replicates: 2000,
      seed: 42,
    };
    const r = simulateCostDistribution(input);
    expect(Math.abs(r.expected - 500_000) / 500_000).toBeLessThan(0.01);
    expect(r.p95).toBeGreaterThan(r.p50);
    expect(simulateCostDistribution(input).p95).toBe(r.p95);
  });

  it("成本区间：均值接近区间中点 × 份数", () => {
    const r = simulateCostDistribution({
      categories: [{ share: 1, finalAwardId: 101, deductedAwardId: null, stockOutAwardId: null }],
      totalDraws: 10_000,
      stocks: new Map(),
      costs: new Map([[101, { minFen: 1, maxFen: 100 }]]),
      replicates: 500,
      seed: 3,
    });
    expect(Math.abs(r.expected - 505_000) / 505_000).toBeLessThan(0.005);
  });

  it("稀有类别：份数期望很小也能抽到，平均值接近期望", () => {
    const r = simulateCostDistribution({
      categories: [
        { share: 0.99998, finalAwardId: 101, deductedAwardId: null, stockOutAwardId: null },
        { share: 0.00002, finalAwardId: 109, deductedAwardId: 109, stockOutAwardId: 101 },
      ],
      totalDraws: 100_000,
      stocks: new Map([[109, 1]]),
      costs: new Map([
        [101, fixed(0)],
        [109, fixed(100_000)],
      ]),
      replicates: 4000,
      seed: 9,
    });
    // 期望抽中 2 次，库存只有 1 份：发出约 1 - P(0 次) ≈ 0.865 份
    expect(r.issuedMean.get(109)!).toBeGreaterThan(0.8);
    expect(r.issuedMean.get(109)!).toBeLessThan(0.93);
    expect(r.stockOutProbability.get(109)!).toBeGreaterThan(0.5);
  });

  it("份数很少时逐份抽成本，结果落在区间内", () => {
    const r = simulateCostDistribution({
      categories: [{ share: 1, finalAwardId: 101, deductedAwardId: null, stockOutAwardId: null }],
      totalDraws: 10,
      stocks: new Map(),
      costs: new Map([[101, { minFen: 1, maxFen: 100 }]]),
      replicates: 200,
      seed: 5,
    });
    expect(r.samples.every((x) => x >= 10 && x <= 1000)).toBe(true);
    expect(r.p95).toBeGreaterThan(r.p50);
  });
});
