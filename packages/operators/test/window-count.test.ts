import { describe, expect, it } from "vitest";
import { bucketCounts, countInWindow, distinctInWindow, isBurst, median } from "../src/index.js";

describe("窗口计数（给风控预留）", () => {
  it("countInWindow：左开右闭", () => {
    expect(countInWindow([1000, 2000, 3000, 4000], 4000, 2000)).toBe(2);
    expect(countInWindow([], 4000, 2000)).toBe(0);
  });

  it("distinctInWindow：同一用户多次只算 1 人", () => {
    const events = [
      { at: 1000, key: "u1" },
      { at: 1500, key: "u1" },
      { at: 1800, key: "u2" },
      { at: 100, key: "u3" },
    ];
    expect(distinctInWindow(events, 2000, 1500)).toBe(2);
  });

  it("bucketCounts：按分钟桶计数", () => {
    expect(bucketCounts([0, 59_999, 60_000, 125_000], 60_000)).toEqual(
      new Map([
        [0, 2],
        [60_000, 1],
        [120_000, 1],
      ]),
    );
  });

  it("median：奇偶个数、空数组", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBe(0);
  });

  it("isBurst：超过基线 k 倍且绝对人数 ≥ N 才算突发", () => {
    const base = { baselineRates: [1, 1, 2, 1, 1], k: 3, minAffected: 50 };
    expect(isBurst({ ...base, currentRate: 4, affected: 60 })).toBe(true);
    // 倍数够但人数不够：1 人变 3 人不是事件
    expect(isBurst({ ...base, currentRate: 4, affected: 3 })).toBe(false);
    // 人数够但倍数不够
    expect(isBurst({ ...base, currentRate: 2, affected: 80 })).toBe(false);
    // 基线为 0 时只看人数
    expect(isBurst({ baselineRates: [], k: 3, minAffected: 50, currentRate: 1, affected: 50 })).toBe(true);
  });
});
