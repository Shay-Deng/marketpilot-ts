import type { MarketingReadPort, TimeWindow } from "@marketpilot/contracts";
import { checkRuleTree, correlateChanges, findFirstBreak, isCorrelatedStageAnomaly, loadOntology, type ChainSnapshot } from "@marketpilot/operators";
import { generateDataset, SCENARIO_IDS, type ScenarioId } from "@marketpilot/simulator";
import { describe, expect, it } from "vitest";
import { FakeReadPort, loadOntologyYaml } from "../src/index.js";

const ontology = loadOntology(loadOntologyYaml());

// 和 RCA 基础取证节点做的事一样：按用户 + 活动 + 时间窗把 8 个阶段查一遍
async function collect(port: MarketingReadPort, userId: string, activityId: string, window: TimeWindow): Promise<ChainSnapshot> {
  const q = { userId, activityId, window };
  const [quota, orders, chain, tree, awardRecords, holds, tasks, ledger, assembly] = await Promise.all([
    port.getAccountQuota(q),
    port.getRaffleOrder(q),
    port.getChainDecision(q),
    port.getTreeDecision(q),
    port.getAwardRecord(q),
    port.getAwardHold(q),
    port.getAwardTask(q),
    port.getRewardLedger(q),
    port.getAssemblyStatus({ activityId }),
  ]);
  const candidates = [...new Set(tree.decisions.map((d) => d.candidateAwardId))];
  const stock = await port.getStockSnapshot({ activityId, awardIds: candidates });
  return {
    userId,
    activityId,
    dataAsOf: quota.dataAsOf,
    quota,
    orders: orders.orders,
    chain: chain.decisions,
    tree: tree.decisions,
    stock: stock.awards,
    assembly,
    awardRecords: awardRecords.records,
    holds: holds.holds,
    tasks: tasks.tasks,
    ledger: ledger.entries,
  };
}

const cases = SCENARIO_IDS.flatMap((s) => [
  { scenario: s, distractor: false },
  { scenario: s, distractor: true },
]);

describe("仿真数据 × 断点算子对拍（F1–F8 及干扰版）", () => {
  it.each(cases)("$scenario（干扰版：$distractor）断点与标准答案一致", async ({ scenario, distractor }) => {
    const ds = generateDataset({ scenario, seed: 42, users: 200, distractor });
    const port = new FakeReadPort(ds);
    const snap = await collect(port, ds.targetUserId, ds.activity.activityId, ds.window);
    const r = findFirstBreak(snap, ontology);
    const want = ds.expected;
    if (want.verdict === "ROOT_CAUSE_FOUND") {
      expect(r.kind).toBe("FAULT");
      if (r.kind === "FAULT") expect([r.finding.stage, r.finding.code]).toEqual([want.stage, want.code]);
    } else {
      expect(r.kind).toBe("EXPECTED");
      if (r.kind === "EXPECTED") expect(r.finding.code).toBe(want.code);
    }
    expect(r.uncheckedStages).toEqual([]);
  });

  // F2（奖品库存被改）和 F5（活动未装配）是全局状态故障，任何抽过该奖品的用户快照里都看得到，不适用这条
  const perEvent = SCENARIO_IDS.filter((s) => s !== "F2" && s !== "F5");
  it.each(perEvent.map((s) => [s] as [ScenarioId]))("%s 的背景流量本身没有故障（换一个普通用户查不出断点或只有预期结果）", async (scenario) => {
    const ds = generateDataset({ scenario, seed: 42, users: 200 });
    const port = new FakeReadPort(ds);
    // 找一个在注入时刻之前就抽完的普通用户
    const early = ds.deductions.find((d) => d.userId !== ds.targetUserId && d.at < "2026-11-20T09:40:00.000Z" && ds.deductions.filter((x) => x.userId === d.userId).every((x) => x.at < "2026-11-20T09:40:00.000Z"));
    if (!early) return;
    const snap = await collect(port, early.userId, ds.activity.activityId, ds.window);
    expect(findFirstBreak(snap, ontology).kind).not.toBe("FAULT");
  });
});

describe("根因场景都能拿到 L3 / L4 证据（plan.md §3 #6 #10）", () => {
  const T = (s: ScenarioId) => {
    const ds = generateDataset({ scenario: s, seed: 42, users: 200 });
    return { ds, port: new FakeReadPort(ds) };
  };

  it.each([
    ["F1", "S7", "AWARD_TASK_STUCK"],
    ["F2", "S5", "STOCK_MISMATCH"],
    ["F5", "S5", "ASSEMBLY_MISSING"],
  ] as const)("%s：同时段同阶段聚合达到阈值，且有断点之前的相关运维事件", async (s, stage, code) => {
    const { ds, port } = T(s);
    const stats = await port.getStageStats({ activityId: ds.activity.activityId, stage, window: ds.window });
    expect(isCorrelatedStageAnomaly(stats, ontology.params.correlatedUsersMin)).toBe(true);
    const events = await port.getOpsEvents({ activityId: ds.activity.activityId, window: ds.window });
    expect(correlateChanges(code, "2026-11-20T10:00:03.000Z", events.events, [])).not.toEqual([]);
  });

  it("F4：规则树静态检查发现缺陷，且有断点之前的配置变更", async () => {
    const { ds, port } = T("F4");
    const cfg = await port.getActivityConfig({ activityId: ds.activity.activityId });
    expect(checkRuleTree(cfg.ruleTree).map((d) => d.code)).toEqual(["STOCK_SUCCESS_TO_FALLBACK"]);
    const events = await port.getOpsEvents({ activityId: ds.activity.activityId, window: ds.window });
    expect(correlateChanges("TREE_MISWIRED", "2026-11-20T10:00:03.000Z", events.events, cfg.changes).length).toBeGreaterThan(0);
    const stats = await port.getStageStats({ activityId: ds.activity.activityId, stage: "S4", window: ds.window });
    expect(stats.anomalousUsers).toBeGreaterThanOrEqual(3);
  });

  it("干扰版里的运维事件都在断点之后，不会被关联成原因", async () => {
    const ds = generateDataset({ scenario: "F3", seed: 42, users: 200, distractor: true });
    const port = new FakeReadPort(ds);
    const events = await port.getOpsEvents({ activityId: ds.activity.activityId, window: ds.window });
    expect(correlateChanges("STOCK_MISMATCH", "2026-11-20T10:00:03.000Z", events.events, [])).toEqual([]);
  });
});

describe("读端口语义", () => {
  const ds = generateDataset({ scenario: "F1", seed: 42, users: 50 });
  const port = new FakeReadPort(ds);
  const q = { userId: ds.targetUserId, activityId: "a1001", window: ds.window };

  it("活动不存在 → NOT_FOUND", async () => {
    await expect(port.getRaffleOrder({ ...q, activityId: "nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("用户没参与活动 → 账户查询 NOT_FOUND，其他查询返回空", async () => {
    await expect(port.getAccountQuota({ ...q, userId: "ghost" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await port.getRaffleOrder({ ...q, userId: "ghost" })).orders).toEqual([]);
  });
  it("时间窗过滤：窗口外的记录不返回", async () => {
    const r = await port.getRaffleOrder({ ...q, window: { from: "2026-11-20T11:00:00.000Z", to: "2026-11-20T12:00:00.000Z" } });
    expect(r.orders).toEqual([]);
  });
  it("返回值不带内部的 userId 字段，符合端口 schema", async () => {
    const r = await port.getAwardTask(q);
    expect(r.tasks[0]).not.toHaveProperty("userId");
  });
  it("风险名单：不在名单里时 listed=false", async () => {
    expect((await port.getRiskListMembership({ userId: ds.targetUserId, activityId: "a1001" })).listed).toBe(false);
  });
  it("库存快照可以只查指定奖品", async () => {
    expect((await port.getStockSnapshot({ activityId: "a1001", awardIds: ["102"] })).awards.map((a) => a.awardId)).toEqual(["102"]);
  });
});
