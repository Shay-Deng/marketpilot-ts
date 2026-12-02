import type { ActivityConfigResult, OpsEvent, StageStatsResult } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { checkRuleTree, correlateChanges, isCorrelatedStageAnomaly } from "../src/index.js";
import { AT } from "./fixtures/scenarios.js";

const goodTree: ActivityConfigResult["ruleTree"] = {
  root: "lock",
  nodes: [
    { id: "lock", type: "RULE_LOCK" },
    { id: "stock", type: "RULE_STOCK" },
    { id: "luck", type: "RULE_LUCK_AWARD" },
  ],
  edges: [
    { from: "lock", to: "stock", when: "ALLOW" },
    { from: "lock", to: "luck", when: "TAKE_OVER" },
    { from: "stock", to: "luck", when: "ALLOW" },
  ],
};

describe("规则树静态检查（等同 V4：库存扣减成功不能连到兜底）", () => {
  it("正确连线没有缺陷", () => {
    expect(checkRuleTree(goodTree)).toEqual([]);
  });

  it("库存节点 TAKE_OVER（扣减成功）连到兜底 → 缺陷", () => {
    const bad = { ...goodTree, edges: [...goodTree.edges, { from: "stock", to: "luck", when: "TAKE_OVER" as const }] };
    expect(checkRuleTree(bad)).toEqual([
      { code: "STOCK_SUCCESS_TO_FALLBACK", from: "stock", to: "luck", message: expect.stringContaining("兜底") },
    ]);
  });

  it("连线指向不存在的节点 → 缺陷", () => {
    const bad = { ...goodTree, edges: [{ from: "lock", to: "ghost", when: "ALLOW" as const }] };
    expect(checkRuleTree(bad).map((d) => d.code)).toEqual(["DANGLING_EDGE"]);
  });

  it("根节点不存在 → 缺陷", () => {
    expect(checkRuleTree({ ...goodTree, root: "nope" }).map((d) => d.code)).toEqual(["MISSING_ROOT"]);
  });
});

describe("同时段同断点聚合 → L3", () => {
  const stats = (anomalousUsers: number): StageStatsResult => ({
    dataAsOf: AT("10:40:00"),
    stage: "S7",
    totalUsers: 200,
    anomalousUsers,
    anomalyDefinition: "x",
  });
  it("异常用户数达到阈值才算多源关联", () => {
    expect(isCorrelatedStageAnomaly(stats(3), 3)).toBe(true);
    expect(isCorrelatedStageAnomaly(stats(2), 3)).toBe(false);
  });
  it("只有目标用户一个人异常（anomalous = 1）不算", () => {
    expect(isCorrelatedStageAnomaly(stats(1), 1)).toBe(false);
  });
});

describe("变更关联 → L4（时间早于断点、类型和故障码相关）", () => {
  const ev = (eventId: string, type: OpsEvent["type"], at: string): OpsEvent => ({ eventId, type, at, target: "t", detail: "d" });
  const events = [
    ev("e1", "CONSUMER_OFFLINE", AT("09:58:00")),
    ev("e2", "CONSUMER_OFFLINE", AT("10:30:00")),
    ev("e3", "REDIS_STOCK_MANUAL_EDIT", AT("09:55:00")),
    ev("e4", "CONFIG_CHANGE", AT("09:00:00")),
    ev("e5", "ACTIVITY_OPENED", AT("09:30:00")),
  ];

  it("F1：断点前的消费者下线是直接原因；断点后的不算", () => {
    expect(correlateChanges("AWARD_TASK_STUCK", AT("10:00:05"), events, []).map((c) => c.ref)).toEqual(["e1"]);
  });

  it("F2：人工改 Redis 库存", () => {
    expect(correlateChanges("STOCK_MISMATCH", AT("10:00:03"), events, []).map((c) => c.ref)).toEqual(["e3"]);
  });

  it("F4：配置变更（运维事件和配置变更记录都算）", () => {
    const changes = [{ changeId: "c1", at: AT("09:10:00"), summary: "改了规则树连线" }];
    expect(correlateChanges("TREE_MISWIRED", AT("10:00:03"), events, changes).map((c) => c.ref)).toEqual(["e4", "c1"]);
  });

  it("F5：活动开放但开放前没有装配事件", () => {
    expect(correlateChanges("ASSEMBLY_MISSING", AT("10:00:03"), events, []).map((c) => c.ref)).toEqual(["e5"]);
    const assembled = [...events, ev("e6", "ACTIVITY_ASSEMBLED", AT("09:20:00"))];
    expect(correlateChanges("ASSEMBLY_MISSING", AT("10:00:03"), assembled, [])).toEqual([]);
  });

  it("没有相关故障码时返回空", () => {
    expect(correlateChanges("LEDGER_MISSING", AT("10:00:03"), events, [])).toEqual([]);
  });
});
