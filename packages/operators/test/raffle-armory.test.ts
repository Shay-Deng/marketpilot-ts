import { describe, expect, it } from "vitest";
import { armoryRateRange, buildArmoryTable, createRng, drawFromTable, tableRates } from "../src/index.js";

describe("armoryRateRange（对照底座 convert）", () => {
  it.each([
    [1, 10],
    [0.5, 10],
    [0.25, 100],
    [0.03, 100],
    [0.0300, 100],
    [0.001, 1000],
    [0.0012, 10_000],
    [0.0002, 100_000],
    [0.0001, 100_000],
    [0.0005, 100_000],
  ])("最小概率 %s → %s", (min, range) => {
    expect(armoryRateRange(min)).toBe(range);
  });
});

describe("buildArmoryTable", () => {
  it("O(1)：格子数 = 范围值 × 概率，截断", () => {
    const t = buildArmoryTable([
      { awardId: 1, rate: 0.905 },
      { awardId: 2, rate: 0.065 },
      { awardId: 3, rate: 0.03 },
    ]);
    expect(t.rateRange).toBe(100);
    expect(t.algorithm).toBe("O1");
    expect([...t.cells.values()]).toEqual([90, 6, 3]);
    // 随机数范围是表的大小 99，不是 100：概率按格子数重新归一
    expect(t.total).toBe(99);
    expect(tableRates(t).get(3)).toBeCloseTo(3 / 99, 12);
  });

  it("O(log n)：0 落空，最后一个奖品少一格", () => {
    const t = buildArmoryTable([
      { awardId: 1, rate: 0.9995 },
      { awardId: 2, rate: 0.0005 },
    ]);
    expect(t.algorithm).toBe("OLOGN");
    expect(t.total).toBe(100_000);
    expect(t.miss).toBe(1);
    expect(t.hits.get(2)).toBe(49);
    expect(t.hits.get(1)).toBe(99_950);
  });

  it("按表抽奖的频率接近表概率", () => {
    const awards = [
      { awardId: 1, rate: 0.9 },
      { awardId: 2, rate: 0.07 },
      { awardId: 3, rate: 0.03 },
    ];
    const t = buildArmoryTable(awards);
    const rng = createRng(7);
    const n = 100_000;
    const count = new Map<number | null, number>();
    for (let i = 0; i < n; i++) {
      const id = drawFromTable(t, [1, 2, 3], rng);
      count.set(id, (count.get(id) ?? 0) + 1);
    }
    for (const a of awards) {
      const sd = Math.sqrt((n * a.rate * (1 - a.rate)));
      expect(Math.abs((count.get(a.awardId) ?? 0) - n * a.rate)).toBeLessThan(4 * sd);
    }
  });

  it("区间表抽到 0 时落空", () => {
    const t = buildArmoryTable([
      { awardId: 1, rate: 0.9999 },
      { awardId: 2, rate: 0.0001 },
    ]);
    expect(drawFromTable(t, [1, 2], () => 0)).toBeNull();
    expect(drawFromTable(t, [1, 2], () => 0.5)).toBe(1);
  });
});
