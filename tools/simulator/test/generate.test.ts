import { describe, expect, it } from "vitest";
import { datasetIdFor, generateDataset, Rng, SCENARIO_IDS } from "../src/index.js";

describe("行为模拟器 + 故障注入器", () => {
  it("同一个 seed 得到同一份数据，不同 seed 不同", () => {
    const a = generateDataset({ scenario: "F1", seed: 42 });
    const b = generateDataset({ scenario: "F1", seed: 42 });
    const c = generateDataset({ scenario: "F1", seed: 43 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(c));
  });

  it("每个场景都有目标用户在 10:00 的那一笔抽奖和标准答案", () => {
    for (const s of SCENARIO_IDS) {
      const ds = generateDataset({ scenario: s, seed: 7, users: 50 });
      expect(ds.deductions.some((d) => d.userId === ds.targetUserId && d.at === "2026-11-20T10:00:00.000Z")).toBe(true);
      expect(ds.expected.verdict).toMatch(/ROOT_CAUSE_FOUND|NO_ISSUE/);
      expect(ds.datasetId).toBe(datasetIdFor({ scenario: s, seed: 7, users: 50 }));
    }
  });

  it("背景用户数量和抽奖次数在合理范围内", () => {
    const ds = generateDataset({ scenario: "F3", seed: 1, users: 200 });
    expect(ds.users).toHaveLength(200);
    expect(ds.orders.length).toBeGreaterThan(200);
    expect(ds.orders.length).toBeLessThanOrEqual(600);
  });

  it("干扰版多了断点之后的运维事件和别的奖品上的残留锁", () => {
    const ds = generateDataset({ scenario: "F1", seed: 42, distractor: true });
    expect(ds.datasetId.endsWith("_d")).toBe(true);
    expect(ds.opsEvents.some((e) => e.target === "award:104")).toBe(true);
    expect(ds.stock.find((s) => s.awardId === "104")!.slotLocks.some((l) => l.orderId === null)).toBe(true);
  });

  it("Rng：区间和权重", () => {
    const r = new Rng(1);
    for (let i = 0; i < 100; i++) {
      const n = r.int(3, 5);
      expect(n).toBeGreaterThanOrEqual(3);
      expect(n).toBeLessThanOrEqual(5);
    }
    expect(r.weighted([{ value: "a", weight: 0 }, { value: "b", weight: 1 }])).toBe("b");
  });
});
