import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AccountQuotaResult,
  ActivityConfigResult,
  AssemblyStatusResult,
  AwardHoldResult,
  AwardRecordResult,
  AwardTaskResult,
  ChainDecisionResult,
  commandEnvelope,
  Evidence,
  OpsEventsResult,
  RaffleOrderResult,
  RcaReport,
  READ_PORT_METHODS,
  READ_PORT_SCHEMAS,
  RewardLedgerResult,
  RiskListMembershipResult,
  RunEvent,
  RunStatus,
  StageId,
  StageStatsResult,
  StockSnapshotResult,
  SubmitRunRequest,
  TimeWindow,
  ToolResult,
  TreeDecisionResult,
  UserScopeQuery,
} from "./index.js";

const T0 = "2026-11-20T00:00:00.000Z";
const T1 = "2026-11-20T00:05:00.000Z";
const window = { from: T0, to: "2026-11-21T00:00:00.000Z" };

// 每个 schema 一个合法样例、一个非法样例
const cases: { name: string; schema: z.ZodType; valid: unknown; invalid: unknown }[] = [
  { name: "StageId", schema: StageId, valid: "S7", invalid: "S9" },
  { name: "TimeWindow", schema: TimeWindow, valid: window, invalid: { from: T1, to: T0 } },
  {
    name: "UserScopeQuery",
    schema: UserScopeQuery,
    valid: { userId: "u1", activityId: "a1", window },
    invalid: { userId: "", activityId: "a1", window },
  },
  {
    name: "AccountQuotaResult",
    schema: AccountQuotaResult,
    valid: {
      dataAsOf: T1,
      totalRemaining: 3,
      monthRemaining: 3,
      dayRemaining: 0,
      dayLimit: 3,
      deductions: [{ deductId: "d1", at: T0, orderId: "o1", dayRemainingAfter: 2 }],
    },
    invalid: { dataAsOf: T1, totalRemaining: -1, monthRemaining: 0, dayRemaining: 0, dayLimit: 3, deductions: [] },
  },
  {
    name: "RaffleOrderResult",
    schema: RaffleOrderResult,
    valid: { dataAsOf: T1, orders: [{ orderId: "o1", at: T0, state: "USED", strategyId: "s1" }] },
    invalid: { dataAsOf: T1, orders: [{ orderId: "o1", at: T0, state: "DONE", strategyId: "s1" }] },
  },
  {
    name: "ChainDecisionResult",
    schema: ChainDecisionResult,
    valid: { dataAsOf: T1, decisions: [{ orderId: "o1", at: T0, node: "BLACKLIST", takeover: true, awardId: "101" }] },
    invalid: { dataAsOf: T1, decisions: [{ orderId: "o1", at: T0, node: "WHITELIST", takeover: true, awardId: null }] },
  },
  {
    name: "TreeDecisionResult",
    schema: TreeDecisionResult,
    valid: {
      dataAsOf: T1,
      decisions: [
        {
          orderId: "o1",
          at: T0,
          path: ["lock", "stock"],
          outcome: "FALLBACK",
          fallbackReason: null,
          stockDeducted: true,
          candidateAwardId: "102",
          awardId: "101",
        },
      ],
    },
    invalid: {
      dataAsOf: T1,
      decisions: [{ orderId: "o1", at: T0, path: [], outcome: "FALLBACK", fallbackReason: "BAD_LUCK", stockDeducted: false, candidateAwardId: "102", awardId: "101" }],
    },
  },
  {
    name: "StockSnapshotResult",
    schema: StockSnapshotResult,
    valid: {
      dataAsOf: T1,
      awards: [
        {
          awardId: "102",
          initialStock: 100,
          redisRemaining: null,
          dbRemaining: 100,
          deductLogCount: 0,
          lastDeductAt: null,
          slotLocks: [{ slotKey: "102_1", at: T0, orderId: null }],
        },
      ],
    },
    invalid: { dataAsOf: T1, awards: [{ awardId: "102", initialStock: 100, dbRemaining: 100, deductLogCount: 0, lastDeductAt: null, slotLocks: [] }] },
  },
  {
    name: "AwardRecordResult",
    schema: AwardRecordResult,
    valid: { dataAsOf: T1, records: [{ orderId: "o1", awardId: "102", at: T0, state: "CREATE", isFallback: false }] },
    invalid: { dataAsOf: T1, records: [{ orderId: "o1", awardId: "102", at: "昨天", state: "CREATE", isFallback: false }] },
  },
  {
    name: "AwardTaskResult",
    schema: AwardTaskResult,
    valid: {
      dataAsOf: T1,
      tasks: [{ taskId: "t1", orderId: "o1", awardId: "102", createdAt: T0, updatedAt: T0, state: "CREATE", retryCount: 0 }],
    },
    invalid: {
      dataAsOf: T1,
      tasks: [{ taskId: "t1", orderId: "o1", awardId: "102", createdAt: T0, updatedAt: T0, state: "CREATE", retryCount: 1.5 }],
    },
  },
  {
    name: "RewardLedgerResult",
    schema: RewardLedgerResult,
    valid: { dataAsOf: T1, entries: [{ ledgerId: "l1", orderId: "o1", awardId: "102", at: T1, amount: 50 }] },
    invalid: { dataAsOf: T1, entries: [{ ledgerId: "l1", orderId: "o1", at: T1, amount: 50 }] },
  },
  {
    name: "ActivityConfigResult",
    schema: ActivityConfigResult,
    valid: {
      dataAsOf: T1,
      activityId: "a1",
      strategyId: "s1",
      state: "OPEN",
      openAt: T0,
      lockThreshold: 1,
      ruleTree: {
        root: "lock",
        nodes: [
          { id: "lock", type: "RULE_LOCK" },
          { id: "stock", type: "RULE_STOCK" },
          { id: "luck", type: "RULE_LUCK_AWARD" },
        ],
        edges: [{ from: "lock", to: "stock", when: "ALLOW" }],
      },
      awards: [{ awardId: "101", name: "随机积分", highValue: false, isFallback: true }],
      changes: [],
    },
    invalid: { dataAsOf: T1, activityId: "a1", strategyId: "s1", state: "RUNNING" },
  },
  {
    name: "AssemblyStatusResult",
    schema: AssemblyStatusResult,
    valid: { dataAsOf: T1, activityId: "a1", assembled: false, assembledAt: null },
    invalid: { dataAsOf: T1, activityId: "a1", assembled: "no", assembledAt: null },
  },
  {
    name: "RiskListMembershipResult",
    schema: RiskListMembershipResult,
    valid: { dataAsOf: T1, listed: true, level: "HIGH", listedAt: T0, reason: "共用设备" },
    invalid: { dataAsOf: T1, listed: true, level: "EXTREME", listedAt: T0, reason: null },
  },
  {
    name: "AwardHoldResult",
    schema: AwardHoldResult,
    valid: { dataAsOf: T1, holds: [{ orderId: "o1", awardId: "105", status: "REVIEW", createdAt: T0, releaseAt: T1 }] },
    invalid: { dataAsOf: T1, holds: [{ orderId: "o1", awardId: "105", status: "WAITING", createdAt: T0, releaseAt: T1 }] },
  },
  {
    name: "StageStatsResult",
    schema: StageStatsResult,
    valid: { dataAsOf: T1, stage: "S7", totalUsers: 200, anomalousUsers: 37, anomalyDefinition: "任务创建超过 T 仍未完成" },
    invalid: { dataAsOf: T1, stage: "S7", totalUsers: 200, anomalousUsers: -1, anomalyDefinition: "" },
  },
  {
    name: "OpsEventsResult",
    schema: OpsEventsResult,
    valid: { dataAsOf: T1, events: [{ eventId: "e1", at: T0, type: "CONSUMER_OFFLINE", target: "award-consumer", detail: "下线" }] },
    invalid: { dataAsOf: T1, events: [{ eventId: "e1", at: T0, type: "REBOOT", target: "x", detail: "" }] },
  },
  {
    name: "Evidence",
    schema: Evidence,
    valid: {
      evidenceId: "ev_abcd1234",
      runId: "r1",
      source: "getAwardTask@v1",
      level: 2,
      stage: "S7",
      contentHash: "0123456789abcdef",
      summary: "任务 t1 创建 40 分钟仍为 CREATE",
      payload: { taskId: "t1" },
      createdAt: T1,
    },
    // 既没有 payload 也没有 resultRef
    invalid: {
      evidenceId: "ev_abcd1234",
      runId: "r1",
      source: "getAwardTask@v1",
      level: 2,
      stage: "S7",
      contentHash: "0123456789abcdef",
      summary: "x",
      createdAt: T1,
    },
  },
  {
    name: "ToolResult",
    schema: ToolResult,
    valid: { ok: false, error: { code: "CIRCUIT_OPEN", message: "熔断中" } },
    invalid: { ok: false, error: { code: "BOOM", message: "x" } },
  },
  { name: "RunStatus", schema: RunStatus, valid: "QUEUED", invalid: "PENDING" },
  {
    name: "SubmitRunRequest",
    schema: SubmitRunRequest,
    valid: { agent: "rca", idempotencyKey: "idem-12345", input: { ticketText: "用户 u1 说抽中了没到账" } },
    invalid: { agent: "unknown_agent", idempotencyKey: "idem-12345", input: { ticketText: "x" } },
  },
  {
    name: "RunEvent",
    schema: RunEvent,
    valid: { runId: "r1", seq: 1, at: T0, type: "step.started", payload: { step: "extract", title: "抽取工单信息" } },
    invalid: { runId: "r1", seq: 0, at: T0, type: "step.started", payload: { step: "extract", title: "x" } },
  },
  {
    name: "CommandEnvelope",
    schema: commandEnvelope(TimeWindow),
    valid: {
      type: "REISSUE_AWARD",
      payload: window,
      idempotencyKey: "o1_102",
      dryRun: true,
      actor: { userId: "cs1", runId: "r1", stepId: "s1" },
    },
    invalid: { type: "REISSUE_AWARD", payload: window, idempotencyKey: "o1_102", actor: { userId: "cs1", runId: "r1", stepId: "s1" } },
  },
];

describe("contracts schema：合法 / 非法样例", () => {
  it.each(cases)("$name 接受合法样例", ({ schema, valid }) => {
    expect(schema.safeParse(valid).success).toBe(true);
  });
  it.each(cases)("$name 拒绝非法样例", ({ schema, invalid }) => {
    expect(schema.safeParse(invalid).success).toBe(false);
  });
});

describe("RcaReport", () => {
  const report = {
    verdict: "ROOT_CAUSE_FOUND",
    rootCause: { stage: "S7", code: "AWARD_TASK_STUCK", summary: "发奖任务卡在创建态" },
    evidence: [{ evidenceId: "ev_task0001", level: 4, summary: "消费者 10:00 下线" }],
    confidence: "high",
    actions: [{ type: "REISSUE_AWARD", risk: "high", needsApproval: true }],
    unknowns: [],
  };

  it("合法报告通过", () => {
    expect(RcaReport.safeParse(report).success).toBe(true);
  });

  it("verdict 非法时拒绝（ROOT_CAUSE 不是合法取值）", () => {
    expect(RcaReport.safeParse({ ...report, verdict: "ROOT_CAUSE" }).success).toBe(false);
  });

  it("证据缺 evidenceId 时拒绝", () => {
    const bad = { ...report, evidence: [{ level: 4, summary: "消费者下线" }] };
    expect(RcaReport.safeParse(bad).success).toBe(false);
  });

  it("evidenceId 格式不对时拒绝", () => {
    const bad = { ...report, evidence: [{ evidenceId: "task0001", level: 4, summary: "x" }] };
    expect(RcaReport.safeParse(bad).success).toBe(false);
  });

  it("ROOT_CAUSE_FOUND 没有 rootCause 时拒绝", () => {
    const { rootCause: _omit, ...rest } = report;
    expect(RcaReport.safeParse(rest).success).toBe(false);
  });

  it("NO_ISSUE 可以没有 rootCause", () => {
    const { rootCause: _omit, ...rest } = report;
    expect(RcaReport.safeParse({ ...rest, verdict: "NO_ISSUE", confidence: "medium" }).success).toBe(true);
  });
});

describe("读端口 schema 表", () => {
  it("14 个方法都登记了入参和出参 schema", () => {
    expect(READ_PORT_METHODS).toHaveLength(14);
    for (const m of READ_PORT_METHODS) {
      expect(READ_PORT_SCHEMAS[m].input).toBeDefined();
      expect(READ_PORT_SCHEMAS[m].output).toBeDefined();
    }
  });

  it("S1–S8 每个阶段至少有一个取证方法", () => {
    const stages = new Set(READ_PORT_METHODS.map((m) => READ_PORT_SCHEMAS[m].stage));
    for (const s of StageId.options) expect(stages.has(s)).toBe(true);
  });
});
