import type { MarketingReadPort, RcaReport } from "@marketpilot/contracts";
import type { BreakResult, ChainSnapshot, Ontology } from "@marketpilot/operators";
import { describe, expect, it } from "vitest";
import { IncidentEngine, MemoryIncidentStore, type MemberRow, type StartRcaRequest, type TicketIn } from "../src/index.js";

// 归并与按人补发（design §工作流③ 归并、§Agent② 批量模式与子 Agent）

const T0 = Date.parse("2026-12-07T10:00:00Z");

// 每个用户的断点由测试指定：key 形如 "S7|S7.task_completes_within_T|AWARD_TASK_STUCK"，"NONE" 表示没有断点
function brOf(key: string, orderId: string): BreakResult {
  if (key === "NONE") return { kind: "NONE", uncheckedStages: [] };
  const [stage, invariantId, code] = key.split("|") as [never, string, string];
  const finding = { invariantId, stage, code, at: "2026-12-07T09:50:00Z", orderId, detail: "x", refs: [] };
  return code.endsWith("FALLBACK") || code.endsWith("TAKEOVER") ? { kind: "EXPECTED", finding: { ...finding, explanation: "预期" }, uncheckedStages: [] } : { kind: "FAULT", finding, otherFindings: [], uncheckedStages: [] };
}

const STUCK = "S7|S7.task_completes_within_T|AWARD_TASK_STUCK";
const FAILED = "S7|S7.task_completes_within_T|AWARD_TASK_FAILED";
const LOCK = "S4|S4.fallback_has_reason|QUOTA_LOCK_FALLBACK";

function snapOf(userId: string, orderId: string, delivered = false): ChainSnapshot {
  return {
    userId,
    activityId: "100301",
    dataAsOf: "2026-12-07T10:00:00Z",
    quota: null,
    orders: [],
    chain: [],
    tree: [],
    stock: [],
    assembly: null,
    awardRecords: [{ orderId, awardId: "102", at: "2026-12-07T09:50:00Z", state: delivered ? "COMPLETED" : "CREATE", isFallback: false }],
    holds: [],
    tasks: [{ taskId: `t-${orderId}`, orderId, awardId: "102", createdAt: "2026-12-07T09:50:00Z", updatedAt: "2026-12-07T09:50:00Z", state: "CREATE", retryCount: 0 }],
    ledger: [],
  } as unknown as ChainSnapshot;
}

function setup(keys: Record<string, string>, opts: { sampleSize?: number } = {}) {
  const store = new MemoryIncidentStore();
  let now = T0;
  const runs: StartRcaRequest[] = [];
  const delivered = new Set<string>();
  const engine = new IncidentEngine({
    store,
    ontology: {} as Ontology,
    port: {} as MarketingReadPort,
    now: () => new Date(now),
    options: { sampleSize: opts.sampleSize ?? 200 },
    startRca: async (r) => {
      runs.push(r);
      return `run-${runs.length}`;
    },
    inspect: async (m: MemberRow) => ({ br: brOf(keys[m.userId]!, `o-${m.userId}`), snap: snapOf(m.userId, `o-${m.userId}`, delivered.has(m.userId)) }),
  });
  const ticket = (userId: string, label: TicketIn["label"] = "RESULT_WRONG"): TicketIn => ({
    ticketId: `tk-${userId}`,
    userId,
    activityId: "100301",
    label,
    ticketText: `用户 ${userId} 在活动 100301 反馈：没到账`,
    claim: "没到账",
    reportedAt: new Date(now).toISOString(),
    drawAt: null,
    drawAwardId: null,
  });
  return { store, engine, runs, ticket, delivered, advance: (ms: number) => (now += ms), keys };
}

const report = (verdict: RcaReport["verdict"], extra: Partial<RcaReport> = {}): RcaReport =>
  ({
    verdict,
    ...(verdict === "ROOT_CAUSE_FOUND" ? { rootCause: { stage: "S7", code: "AWARD_TASK_STUCK", summary: "x" } } : {}),
    evidence: [],
    confidence: "high",
    actions: verdict === "ROOT_CAUSE_FOUND" ? [{ type: "REISSUE_AWARD", risk: "high", needsApproval: true }] : [],
    unknowns: [],
    ...extra,
  }) as RcaReport;

describe("IncidentEngine", () => {
  it("一个人也开 incident，就是普通的单用户排查：代表就是他自己", async () => {
    const { engine, store, runs, ticket, advance } = setup({ u1: STUCK });
    const m = await engine.attach(ticket("u1"));
    expect(m.rank).toBe(1);
    expect(m.status).toBe("GROUPED");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.rep.userId).toBe("u1");
    await engine.onRunFinished("run-1", { status: "DONE", report: report("ROOT_CAUSE_FOUND") });
    expect((await store.getMember("tk-u1"))!.status).toBe("VERIFY");
    await engine.verifierTick(5);
    // 不满 50 人：等够 30 秒再出卡，不在每个空档都出一张
    expect((await store.getMember("tk-u1"))!.status).toBe("VERIFIED");
    advance(30_000);
    await engine.verifierTick(5);
    const after = (await store.getMember("tk-u1"))!;
    expect(after.status).toBe("CARDED");
    expect(after.orderId).toBe("o-u1");
    expect(store.cards.size).toBe(1);
  });

  it("同一个分组键只起一次排查；不同键各起一次", async () => {
    const { engine, runs, ticket } = setup({ u1: STUCK, u2: STUCK, u3: FAILED, u4: STUCK });
    for (const u of ["u1", "u2", "u3", "u4"]) await engine.attach(ticket(u));
    expect(runs.map((r) => r.groupKey)).toEqual([STUCK, FAILED]);
  });

  it("组员逐人核对后按人补发，每张卡最多 50 人", async () => {
    const keys = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`u${i}`, STUCK]));
    const { engine, store, ticket, advance } = setup(keys);
    for (const u of Object.keys(keys)) await engine.attach(ticket(u));
    await engine.onRunFinished("run-1", { status: "DONE", report: report("ROOT_CAUSE_FOUND") });
    for (let i = 0; i < 5; i++) await engine.verifierTick(5);
    advance(30_000);
    await engine.verifierTick(5);
    const sizes = [...store.cards.values()].map((c) => [...store.members.values()].filter((m) => m.cardId === c.cardId).length).sort((a, b) => b - a);
    expect(sizes).toEqual([50, 50, 20]);
  });

  it("预期结果的组不补发，给不是故障的答复；有断点却判成不是故障的算分歧，转人工", async () => {
    const { engine, store, ticket } = setup({ a: LOCK, b: STUCK });
    await engine.attach(ticket("a"));
    await engine.attach(ticket("b"));
    await engine.onRunFinished("run-1", { status: "DONE", report: report("NO_ISSUE", { expectedCode: "QUOTA_LOCK_FALLBACK" }) });
    await engine.onRunFinished("run-2", { status: "DONE", report: report("NO_ISSUE") });
    await engine.verifierTick(5);
    expect((await store.getMember("tk-a"))!.status).toBe("ANSWERED");
    expect((await store.getMember("tk-b"))!.status).toBe("MANUAL");
    expect((await store.getGroup((await store.getMember("tk-b"))!.incidentKey, STUCK))!.divergent).toBe(true);
    expect(store.cards.size).toBe(0);
  });

  it("前 200 人当场分组；其余进后台核对队列，按限速核对", async () => {
    const keys = Object.fromEntries(Array.from({ length: 230 }, (_, i) => [`u${i}`, STUCK]));
    const { engine, store, ticket, advance } = setup(keys);
    for (const u of Object.keys(keys)) await engine.attach(ticket(u));
    const all = [...store.members.values()];
    expect(all.filter((m) => m.status === "GROUPED")).toHaveLength(200);
    expect(all.filter((m) => m.status === "PENDING")).toHaveLength(30);
    await engine.verifierTick(5);
    expect([...store.members.values()].filter((m) => m.status === "PENDING")).toHaveLength(25);
    await engine.onRunFinished("run-1", { status: "DONE", report: report("ROOT_CAUSE_FOUND") });
    for (let i = 0; i < 10; i++) await engine.verifierTick(5);
    advance(30_000);
    await engine.verifierTick(5);
    const cardedUsers = [...store.members.values()].filter((m) => m.status === "CARDED").length;
    expect(cardedUsers).toBe(230);
  });

  it("核对时分组键变了：移出原组、按新键归组，新键起新的排查", async () => {
    const { engine, store, runs, ticket, keys } = setup({ u1: STUCK, u2: STUCK });
    await engine.attach(ticket("u1"));
    await engine.attach(ticket("u2"));
    keys["u2"] = FAILED;
    await engine.onRunFinished("run-1", { status: "DONE", report: report("ROOT_CAUSE_FOUND") });
    await engine.verifierTick(5);
    const u2 = (await store.getMember("tk-u2"))!;
    expect(u2.groupKey).toBe(FAILED);
    expect(u2.mismatches).toBe(1);
    expect(u2.status).toBe("GROUPED");
    expect(runs.map((r) => r.groupKey)).toEqual([STUCK, FAILED]);
  });

  it("核对时奖品已经到账：不补发，转人工确认", async () => {
    const { engine, store, ticket, delivered } = setup({ u1: STUCK });
    await engine.attach(ticket("u1"));
    await engine.onRunFinished("run-1", { status: "DONE", report: report("ROOT_CAUSE_FOUND") });
    delivered.add("u1");
    await engine.verifierTick(5);
    expect((await store.getMember("tk-u1"))!.status).toBe("MANUAL");
  });

  it("代表的排查没跑完换人重来，两次都失败就整组转人工", async () => {
    const { engine, store, runs, ticket } = setup({ u1: STUCK, u2: STUCK });
    await engine.attach(ticket("u1"));
    await engine.attach(ticket("u2"));
    await engine.onRunFinished("run-1", { status: "FAILED", report: null });
    expect(runs).toHaveLength(2);
    expect(runs[1]!.rep.userId).toBe("u2");
    await engine.onRunFinished("run-2", { status: "FAILED", report: null });
    await engine.verifierTick(5);
    expect([...store.members.values()].every((m) => m.status === "MANUAL")).toBe(true);
  });

  it("系统报错只为计数和告警归并：直接转值班，不起排查", async () => {
    const { engine, runs, ticket } = setup({ u1: STUCK });
    const m = await engine.attach(ticket("u1", "SYSTEM_ERROR"));
    expect(m.status).toBe("MANUAL");
    expect(runs).toHaveLength(0);
  });

  it("安静 30 分钟后关闭，再来的工单开新的 incident", async () => {
    const { engine, ticket, advance, store } = setup({ u1: STUCK, u2: STUCK, u3: STUCK });
    const a = await engine.attach(ticket("u1"));
    advance(10 * 60_000);
    const b = await engine.attach(ticket("u2"));
    expect(b.incidentKey).toBe(a.incidentKey);
    advance(31 * 60_000);
    expect(await engine.closeQuiet()).toEqual([a.incidentKey]);
    const c = await engine.attach(ticket("u3"));
    expect(c.incidentKey).not.toBe(a.incidentKey);
    expect(store.incidents.size).toBe(2);
  });
});
