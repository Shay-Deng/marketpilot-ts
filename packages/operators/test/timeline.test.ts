import { describe, expect, it } from "vitest";
import { buildTimeline, type ChainSnapshot } from "../src/index.js";
import { AT, F8, healthy } from "./fixtures/scenarios.js";

describe("时间线拼接", () => {
  it("把 8 个阶段的记录按时间合并", () => {
    const tl = buildTimeline(healthy());
    expect(tl.map((e) => e.stage)).toEqual(["S1", "S2", "S3", "S4", "S5", "S5", "S6", "S7", "S7", "S8"]);
    expect(tl.every((e, i) => i === 0 || tl[i - 1]!.at <= e.at)).toBe(true);
  });

  it("输入时间乱序时输出仍然有序", () => {
    const s = healthy();
    s.tasks = [...s.tasks!].reverse();
    s.orders = [
      { orderId: "o2", at: AT("10:30:00"), state: "CREATE", strategyId: "s1" },
      ...s.orders!,
    ];
    const tl = buildTimeline(s);
    const times = tl.map((e) => e.at);
    expect(times).toEqual([...times].sort());
  });

  it("同一时刻按阶段顺序排", () => {
    const s = healthy();
    // S5 的扣减时间和 S4 决策时间都是 10:00:03
    const tl = buildTimeline(s).filter((e) => e.at === AT("10:00:03"));
    expect(tl.map((e) => e.stage)).toEqual(["S4", "S5", "S5"]);
  });

  it("重复记录只保留一条", () => {
    const s = healthy();
    s.orders = [...s.orders!, ...s.orders!];
    s.ledger = [...s.ledger!, ...s.ledger!];
    expect(buildTimeline(s).filter((e) => e.stage === "S2")).toHaveLength(1);
    expect(buildTimeline(s).filter((e) => e.stage === "S8")).toHaveLength(1);
  });

  it("入账记录带金额时写出金额；底座不逐笔记金额时不编一个 0", () => {
    const s = healthy();
    const withAmount = buildTimeline(s).find((e) => e.stage === "S8")!;
    expect(withAmount.summary).toMatch(/^入账 \d/);
    s.ledger = s.ledger!.map(({ amount: _a, ...rest }) => rest);
    const noAmount = buildTimeline(s).find((e) => e.stage === "S8")!;
    expect(noAmount.summary).toContain("已到账");
    expect(noAmount.summary).not.toContain("入账 0");
    expect(noAmount.summary).not.toContain("undefined");
  });

  it("空快照得到空时间线", () => {
    const s: ChainSnapshot = {
      userId: "u",
      activityId: "a",
      dataAsOf: AT("10:00:00"),
      quota: null,
      orders: null,
      chain: null,
      tree: null,
      stock: null,
      assembly: null,
      awardRecords: null,
      holds: null,
      tasks: null,
      ledger: null,
    };
    expect(buildTimeline(s)).toEqual([]);
  });

  it("待发放记录和任务都进时间线，每条带可读摘要", () => {
    const tl = buildTimeline(F8());
    const hold = tl.find((e) => e.kind === "award_hold");
    expect(hold?.stage).toBe("S6");
    expect(tl.every((e) => e.summary.length > 0)).toBe(true);
  });
});
