import type { AwardRecord, RaffleOrder } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { type ChainSnapshot, narrowToOrder, pickDrawOrder } from "../src/index.js";

const AT = (hms: string) => `2026-12-05T21:${hms}.000Z`;
const order = (orderId: string, at: string): RaffleOrder => ({ orderId, at, state: "USED", strategyId: "100006" });
const record = (orderId: string, awardId: string, at: string): AwardRecord => ({ orderId, awardId, at, state: "COMPLETED", isFallback: false });

describe("用户指明了哪一次抽奖：从时间窗里挑出那一笔订单", () => {
  const orders = [order("o1", AT("36:00")), order("o2", AT("36:02")), order("o3", AT("36:05"))];
  const records = [record("o1", "101", AT("36:00")), record("o2", "107", AT("36:02")), record("o3", "101", AT("36:05"))];

  it("取离抽奖时间最近的那一笔", () => {
    expect(pickDrawOrder(orders, records, AT("36:04"))).toBe("o3");
  });

  it("带了奖品时优先匹配奖品：时间差一两秒也不会挑错", () => {
    // 页面换算的时间有 1 秒左右的误差：36:01 离 o1、o2 一样近，用户看到的是 101
    expect(pickDrawOrder(orders, records, AT("36:01"), "101")).toBe("o1");
    expect(pickDrawOrder(orders, records, AT("36:04"), "107")).toBe("o2");
  });

  it("奖品对不上任何一笔时按时间挑；没有订单返回 null", () => {
    expect(pickDrawOrder(orders, records, AT("36:04"), "999")).toBe("o3");
    expect(pickDrawOrder([], [], AT("36:04"))).toBeNull();
  });

  it("快照收窄到这一笔：每个阶段只留这笔订单的记录，账户余额保留", () => {
    const s: ChainSnapshot = {
      userId: "u",
      activityId: "100301",
      dataAsOf: AT("40:00"),
      quota: {
        dataAsOf: AT("40:00"),
        totalRemaining: 1,
        monthRemaining: 1,
        dayRemaining: 1,
        dayLimit: 10,
        deductions: [
          { deductId: "d1", at: AT("36:00"), orderId: "o1", dayRemainingAfter: 3 },
          { deductId: "d2", at: AT("36:02"), orderId: "o2", dayRemainingAfter: 2 },
        ],
      },
      orders,
      chain: null,
      tree: null,
      stock: [],
      assembly: null,
      awardRecords: records,
      holds: [],
      tasks: null,
      ledger: [{ ledgerId: "l1", orderId: "o1", awardId: "101", at: AT("36:01") }],
    };
    const n = narrowToOrder(s, "o2");
    expect(n.orders!.map((o) => o.orderId)).toEqual(["o2"]);
    expect(n.awardRecords!.map((r) => r.orderId)).toEqual(["o2"]);
    expect(n.quota!.deductions.map((d) => d.deductId)).toEqual(["d2"]);
    expect(n.quota!.dayRemaining).toBe(1);
    expect(n.ledger).toEqual([]);
    // 没查到的阶段仍然是 null（未检查），不能变成空数组冒充"查过、没有记录"
    expect(n.chain).toBeNull();
    expect(n.tasks).toBeNull();
  });
});
