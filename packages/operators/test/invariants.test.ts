import { describe, expect, it } from "vitest";
import { findFirstBreak, type ChainSnapshot } from "../src/index.js";
import { AT, DATA_AS_OF, EXPECTED, F1, F2, F3, F6, healthy, SCENARIOS } from "./fixtures/scenarios.js";
import { ontology } from "./helpers.js";

describe("不变量断点：F1–F8 标准场景", () => {
  it.each(Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[])("%s 的断点与标准答案一致", (name) => {
    const r = findFirstBreak(SCENARIOS[name](), ontology);
    const want = EXPECTED[name];
    expect(r.kind).toBe(want.kind);
    if (r.kind === "NONE") throw new Error("不应没有断点");
    expect(r.finding.stage).toBe(want.stage);
    expect(r.finding.code).toBe(want.code);
  });

  it("健康链路没有断点，8 个阶段都查过", () => {
    const r = findFirstBreak(healthy(), ontology);
    expect(r).toEqual({ kind: "NONE", uncheckedStages: [] });
  });

  it("预期结果带固定的客服话术", () => {
    const r = findFirstBreak(F3(), ontology);
    expect(r.kind).toBe("EXPECTED");
    if (r.kind === "EXPECTED") expect(r.finding.explanation).toContain("解锁门槛");
  });

  it("故障断点带断点时刻和相关订单", () => {
    const r = findFirstBreak(F1(), ontology);
    if (r.kind !== "FAULT") throw new Error("应为故障断点");
    expect(r.finding).toMatchObject({ orderId: "o1", at: AT("10:00:05"), invariantId: "S7.task_completes_within_T" });
    expect(r.finding.detail).toContain("约 40 分钟");
  });
});

describe("不变量断点：库存对账不平只算受影响用户的断点", () => {
  // 奖品 102 的 Redis 被改成 0：减少量 100 ≠ 扣减流水 1（全局异常，发生在用户这次抽奖之后）
  const mismatch = (s: ChainSnapshot) => {
    s.stock![0] = { ...s.stock![0]!, redisRemaining: 0, lastDeductAt: AT("10:00:03") };
    return s;
  };

  it("F1 + 全局库存不平：用户这次扣库存成功 → 断点仍是用户自己的 S7，库存不平放进 otherFindings 并注明无关", () => {
    const r = findFirstBreak(mismatch(F1()), ontology);
    if (r.kind !== "FAULT") throw new Error("应为故障断点");
    expect(r.finding.stage).toBe("S7");
    const other = r.otherFindings.find((f) => f.code === "STOCK_MISMATCH");
    expect(other?.stage).toBe("S5");
    expect(other?.detail).toContain("与该用户本次抽奖无关");
  });

  it("用户自己的链路健康、只有全局库存不平 → 用户没有故障断点", () => {
    expect(findFirstBreak(mismatch(healthy()), ontology).kind).toBe("NONE");
  });

  it("次数锁拦下、没走到库存节点 → 库存不平不算它的断点，仍是预期结果", () => {
    const s = mismatch(F3());
    s.stock![0] = { ...s.stock![0]!, deductLogCount: 1 };
    expect(findFirstBreak(s, ontology).kind).toBe("EXPECTED");
  });

  it("用户抽中该奖品时库存扣减失败 → 库存不平就是它的断点（F2），断点时刻是那次抽奖", () => {
    const r = findFirstBreak(F2(), ontology);
    if (r.kind !== "FAULT") throw new Error("应为故障断点");
    expect(r.finding).toMatchObject({ stage: "S5", code: "STOCK_MISMATCH", at: AT("10:00:03") });
  });
});

describe("不变量断点：边界情况", () => {
  it("空时间线（一条记录都没有）→ 没有断点", () => {
    const s: ChainSnapshot = {
      ...healthy(),
      quota: { ...healthy().quota!, deductions: [] },
      orders: [],
      chain: [],
      tree: [],
      stock: [],
      awardRecords: [],
      holds: [],
      tasks: [],
      ledger: [],
    };
    expect(findFirstBreak(s, ontology).kind).toBe("NONE");
  });

  it("没查到的阶段记进 uncheckedStages", () => {
    const s = healthy();
    s.tasks = null;
    s.ledger = null;
    expect(findFirstBreak(s, ontology)).toEqual({ kind: "NONE", uncheckedStages: ["S7", "S8"] });
  });

  it("T 刚好到期不算卡住，超过 1 秒才算", () => {
    const s = F1();
    s.dataAsOf = AT("10:05:05");
    expect(findFirstBreak(s, ontology).kind).toBe("NONE");
    s.dataAsOf = AT("10:05:06");
    expect(findFirstBreak(s, ontology).kind).toBe("FAULT");
  });

  it("写回窗口内的库存差异不算断点，窗口外才算", () => {
    const s = F2();
    s.stock![0]!.lastDeductAt = AT("10:39:30");
    // F2 的 S4 是"售罄走兜底"，在没有库存故障时是预期结果
    expect(findFirstBreak(s, ontology).kind).toBe("EXPECTED");
    s.stock![0]!.lastDeductAt = AT("10:38:59");
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("STOCK_MISMATCH");
  });

  it("写回窗口边界：恰好 60 秒仍在窗口内", () => {
    const s = F2();
    s.stock![0]!.lastDeductAt = AT("10:39:00");
    expect(findFirstBreak(s, ontology).kind).toBe("EXPECTED");
  });

  it("多个断点只报第一个（按 S1→S8），其余放进 otherFindings", () => {
    const s = F1();
    // 再打破 S2：订单已使用却没有中奖记录
    s.orders = [...s.orders!, { orderId: "o2", at: AT("10:10:00"), state: "USED", strategyId: "s1" }];
    s.quota!.deductions.push({ deductId: "d2", at: AT("10:09:59"), orderId: "o2", dayRemainingAfter: 1 });
    const r = findFirstBreak(s, ontology);
    if (r.kind !== "FAULT") throw new Error("应为故障断点");
    expect(r.finding.stage).toBe("S2");
    expect(r.otherFindings.map((f) => f.stage)).toContain("S7");
  });

  it("干扰异常在断点之后：仍然报第一个断点", () => {
    const s = F1();
    // S8 的干扰：另一笔已完成任务没有入账
    s.orders!.push({ orderId: "o3", at: AT("10:20:00"), state: "USED", strategyId: "s1" });
    s.quota!.deductions.push({ deductId: "d3", at: AT("10:19:59"), orderId: "o3", dayRemainingAfter: 1 });
    s.chain!.push({ orderId: "o3", at: AT("10:20:01"), node: "WEIGHT", takeover: false, awardId: null });
    s.tree!.push({ ...s.tree![0]!, orderId: "o3", at: AT("10:20:02") });
    s.awardRecords!.push({ orderId: "o3", awardId: "102", at: AT("10:20:03"), state: "COMPLETED", isFallback: false });
    s.tasks!.push({ taskId: "t3", orderId: "o3", awardId: "102", createdAt: AT("10:20:04"), updatedAt: AT("10:20:05"), state: "COMPLETED", retryCount: 0 });
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.stage).toBe("S7");
  });

  it("干扰异常落在别的奖品上：不影响本用户的判定", () => {
    const s = F3();
    s.stock!.push({ awardId: "999", initialStock: 10, redisRemaining: 0, dbRemaining: 10, deductLogCount: 0, lastDeductAt: null, slotLocks: [] });
    expect(findFirstBreak(s, ontology).kind).toBe("EXPECTED");
  });

  it("故障断点优先于预期结果（F2：S4 售罄是预期，但 S5 有故障）", () => {
    expect(findFirstBreak(F2(), ontology).kind).toBe("FAULT");
  });

  it("S1：扣了次数却没有订单", () => {
    const s = healthy();
    s.quota!.deductions.push({ deductId: "d9", at: AT("10:30:00"), orderId: null, dayRemainingAfter: 1 });
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("ORDER_MISSING");
  });

  it("S1：扣减记录的订单号查不到订单", () => {
    const s = healthy();
    s.quota!.deductions.push({ deductId: "d9", at: AT("10:30:00"), orderId: "o404", dayRemainingAfter: 1 });
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("ORDER_MISSING");
  });

  it("S3：接管了却还进了规则树", () => {
    const s = F6();
    s.tree = healthy().tree;
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("CHAIN_TAKEOVER_LEAK");
  });

  it("S5：Redis 剩余大于数据库剩余", () => {
    const s = healthy();
    s.stock![0]!.redisRemaining = 100;
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("STOCK_REDIS_AHEAD");
  });

  it("S5：残留库存位锁（没有对应订单）", () => {
    const s = healthy();
    s.stock![0]!.slotLocks.push({ slotKey: "102_98", at: AT("10:01:00"), orderId: null });
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("STOCK_SLOT_LOCK_ORPHAN");
  });

  it("S5：装配状态没查到时，用 Redis key 缺失判断未装配", () => {
    const s = healthy();
    s.assembly = null;
    s.stock![0]!.redisRemaining = null;
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("ASSEMBLY_MISSING");
  });

  it("S6：待发放超过复核时限 + 缓冲仍没有任务 → 故障", () => {
    const s = SCENARIOS.F8();
    s.dataAsOf = AT("12:10:05");
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("AWARD_TASK_MISSING");
  });

  it("S6：待发放已驳回 → 不再要求发奖任务，也不算故障", () => {
    const s = SCENARIOS.F8();
    s.holds![0]!.status = "REJECTED";
    expect(findFirstBreak(s, ontology).kind).toBe("NONE");
  });

  it("S6：中奖了却没有任务也没有待发放记录", () => {
    const s = healthy();
    s.tasks = [];
    s.ledger = [];
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("AWARD_TASK_MISSING");
  });

  it("S7：任务失败且超过 T 也算卡住", () => {
    const s = F1();
    s.tasks![0]!.state = "FAIL";
    s.tasks![0]!.retryCount = 3;
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.detail).toContain("FAIL");
  });

  it("S8：任务已完成却没有入账", () => {
    const s = healthy();
    s.ledger = [];
    const r = findFirstBreak(s, ontology);
    expect(r.kind === "FAULT" && r.finding.code).toBe("LEDGER_MISSING");
  });

  it("dataAsOf 来自快照，不依赖系统时钟", () => {
    const s = F1();
    expect(s.dataAsOf).toBe(DATA_AS_OF);
    const a = findFirstBreak(s, ontology);
    const b = findFirstBreak(s, ontology);
    expect(a).toEqual(b);
  });
});
