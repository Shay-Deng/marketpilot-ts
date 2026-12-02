import { describe, expect, it } from "vitest";
import { computeUrgency } from "../src/index.js";

describe("紧急程度（design.md §活动风险）", () => {
  const base = {
    verdict: "GANG_REENTRY" as const,
    highValueInitial: 1000,
    highValueRemaining: 200,
    consumedLast10Min: 100,
    batchHighValueTaken: 150,
    signalsTriggered: 1,
  };

  it("30 分钟内抽完且这批账号拿走 >10% → P0", () => {
    // 每分钟 10 个，剩 200 → 20 分钟
    expect(computeUrgency(base)).toBe("P0");
  });

  it("消耗慢（超过 30 分钟）→ P1", () => {
    expect(computeUrgency({ ...base, consumedLast10Min: 50 })).toBe("P1");
  });

  it("这批账号拿走 ≤10% → P1", () => {
    expect(computeUrgency({ ...base, batchHighValueTaken: 100 })).toBe("P1");
  });

  it("最近 10 分钟没有消耗 → 不会抽完 → P1", () => {
    expect(computeUrgency({ ...base, consumedLast10Min: 0 })).toBe("P1");
  });

  it("INCONCLUSIVE 一律 P2", () => {
    expect(computeUrgency({ ...base, verdict: "INCONCLUSIVE" })).toBe("P2");
  });

  it("没有触发任何信号 → P2", () => {
    expect(computeUrgency({ ...base, signalsTriggered: 0, consumedLast10Min: 1 })).toBe("P2");
  });
});
