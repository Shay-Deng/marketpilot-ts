import type { ActivityConfigResult, OpsEvent, StageStatsResult } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { checkRuleTree, correlateChanges, isCorrelatedStageAnomaly, treeScope } from "../src/index.js";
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

  it("次数锁节点 ALLOW（已解锁）直接连到兜底 → 缺陷：解锁的用户永远拿不到奖品", () => {
    const bad = {
      ...goodTree,
      edges: [
        { from: "lock", to: "luck", when: "ALLOW" as const },
        { from: "lock", to: "luck", when: "TAKE_OVER" as const },
        { from: "stock", to: "luck", when: "ALLOW" as const },
      ],
    };
    expect(checkRuleTree(bad)).toEqual([
      { code: "LOCK_PASS_TO_FALLBACK", from: "lock", to: "luck", message: expect.stringContaining("兜底") },
    ]);
  });

  it("多棵树合并成一张图时每棵树的连线都检查", () => {
    const merged: ActivityConfigResult["ruleTree"] = {
      root: "t1.stock",
      nodes: [
        { id: "t1.stock", type: "RULE_STOCK" },
        { id: "t1.luck", type: "RULE_LUCK_AWARD" },
        { id: "t2.lock", type: "RULE_LOCK" },
        { id: "t2.stock", type: "RULE_STOCK" },
        { id: "t2.luck", type: "RULE_LUCK_AWARD" },
      ],
      edges: [
        { from: "t1.stock", to: "t1.luck", when: "ALLOW" },
        { from: "t1.stock", to: "t1.luck", when: "TAKE_OVER" },
        { from: "t2.lock", to: "t2.luck", when: "ALLOW" },
        { from: "t2.stock", to: "t2.luck", when: "ALLOW" },
      ],
    };
    expect(checkRuleTree(merged).map((d) => `${d.code}:${d.from}`)).toEqual([
      "STOCK_SUCCESS_TO_FALLBACK:t1.stock",
      "LOCK_PASS_TO_FALLBACK:t2.lock",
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

  it("规则树错配只关联改过断点所在那棵树的变更：别的树、黑名单的变更不算", () => {
    const tev = (eventId: string, target: string, detail: string): OpsEvent => ({ eventId, type: "CONFIG_CHANGE", at: AT("09:30:00"), target, detail });
    const evs = [tev("x1", "rule_tree:tree_luck_award", "新增连线"), tev("x2", "rule_tree:tree_lock_3", "改了连线")];
    const changes = [
      { changeId: "c1", at: AT("09:10:00"), summary: "规则树 tree_luck_award 新增连线 rule_stock -[TAKE_OVER]-> rule_luck_award" },
      { changeId: "c2", at: AT("09:20:00"), summary: "策略 100006 黑名单新增用户 u9" },
      { changeId: "c3", at: AT("09:40:00"), summary: "规则树 tree_lock_3 修改连线" },
    ];
    const scope = treeScope(["tree_lock_3.rule_lock", "tree_lock_3.rule_luck_award"]);
    expect(scope).toEqual(["tree_lock_3"]);
    expect(correlateChanges("TREE_MISWIRED", AT("10:00:03"), evs, changes, scope).map((c) => c.ref)).toEqual(["x2", "c3"]);
    // 一条相关变更都没有：不关联（种子数据里本来就错的配置，不是最近改坏的）
    expect(correlateChanges("TREE_MISWIRED", AT("10:00:03"), evs.slice(0, 1), changes.slice(0, 2), scope)).toEqual([]);
    // 节点 id 不带树前缀（只有一棵树）时不限定范围
    expect(treeScope(["lock", "luck"])).toEqual([]);
  });

  it("规则树静态检查可以只看断点所在的树", () => {
    const tree = {
      root: "a.lock",
      nodes: [
        { id: "a.lock", type: "RULE_LOCK" as const },
        { id: "a.stock", type: "RULE_STOCK" as const },
        { id: "a.luck", type: "RULE_LUCK_AWARD" as const },
        { id: "b.lock", type: "RULE_LOCK" as const },
        { id: "b.luck", type: "RULE_LUCK_AWARD" as const },
      ],
      edges: [
        { from: "a.lock", to: "a.stock", when: "ALLOW" as const },
        { from: "b.lock", to: "b.luck", when: "ALLOW" as const },
      ],
    };
    expect(checkRuleTree(tree).map((d) => d.from)).toEqual(["b.lock"]);
    expect(checkRuleTree(tree, ["a"])).toEqual([]);
    expect(checkRuleTree(tree, ["b"]).map((d) => d.code)).toEqual(["LOCK_PASS_TO_FALLBACK"]);
  });

  it("F5：活动开放但开放前没有装配事件", () => {
    expect(correlateChanges("ASSEMBLY_MISSING", AT("10:00:03"), events, []).map((c) => c.ref)).toEqual(["e5"]);
    const assembled = [...events, ev("e6", "ACTIVITY_ASSEMBLED", AT("09:20:00"))];
    expect(correlateChanges("ASSEMBLY_MISSING", AT("10:00:03"), assembled, [])).toEqual([]);
  });

  it("没有相关故障码时返回空", () => {
    expect(correlateChanges("LEDGER_MISSING", AT("10:00:03"), events, [])).toEqual([]);
  });

  it("运行时故障只看断点前 60 分钟内的事件，并且只取离断点最近的 3 条", () => {
    const many = [
      ev("old", "DEPLOY", AT("08:30:00")),
      ev("d1", "DEPLOY", AT("09:20:00")),
      ev("d2", "DEPLOY", AT("09:40:00")),
      ev("d3", "CONSUMER_OFFLINE", AT("09:50:00")),
      ev("d4", "DEPLOY", AT("09:58:00")),
    ];
    // 08:30 超出 60 分钟；剩下 4 条取最近 3 条，按时间先后返回
    expect(correlateChanges("AWARD_TASK_STUCK", AT("10:00:05"), many, []).map((c) => c.ref)).toEqual(["d2", "d3", "d4"]);
  });

  it("配置类故障不限回看时间（错配可能是很久以前改的），但同样最多 3 条", () => {
    const changes = [1, 2, 3, 4].map((i) => ({ changeId: `c${i}`, at: AT(`0${i}:00:00`), summary: "改配置" }));
    expect(correlateChanges("TREE_MISWIRED", AT("10:00:03"), [], changes).map((c) => c.ref)).toEqual(["c2", "c3", "c4"]);
  });
});
