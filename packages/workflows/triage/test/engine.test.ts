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

// draws：时间窗里有没有抽奖订单；null 表示读订单失败
function snapOf(userId: string, orderId: string, delivered = false, draws: boolean | null = true): ChainSnapshot {
  return {
    userId,
    activityId: "100301",
    dataAsOf: "2026-12-07T10:00:00Z",
    quota: null,
    orders: draws === null ? null : draws ? [{ orderId, at: "2026-12-07T09:50:00Z" }] : [],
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

function setup(keys: Record<string, string>, opts: { sampleSize?: number; soloPerHour?: number; port?: Partial<MarketingReadPort> } = {}) {
  const store = new MemoryIncidentStore();
  let now = T0;
  const runs: StartRcaRequest[] = [];
  const delivered = new Set<string>();
  const draws = new Map<string, boolean | null>();
  const engine = new IncidentEngine({
    store,
    ontology: {} as Ontology,
    port: (opts.port ?? {}) as MarketingReadPort,
    now: () => new Date(now),
    options: { sampleSize: opts.sampleSize ?? 200, ...(opts.soloPerHour ? { soloPerHour: opts.soloPerHour } : {}) },
    startRca: async (r) => {
      runs.push(r);
      return `run-${runs.length}`;
    },
    inspect: async (m: MemberRow) => ({ br: brOf(keys[m.userId]!, `o-${m.userId}`), snap: snapOf(m.userId, `o-${m.userId}`, delivered.has(m.userId), draws.has(m.userId) ? draws.get(m.userId)! : true) }),
  });
  const ticket = (userId: string, label: TicketIn["label"] = "RESULT_WRONG", drawAt: string | null = null): TicketIn => ({
    ticketId: `tk-${userId}`,
    userId,
    activityId: "100301",
    label,
    ticketText: `用户 ${userId} 在活动 100301 反馈：没到账`,
    claim: "没到账",
    reportedAt: new Date(now).toISOString(),
    drawAt,
    drawAwardId: null,
  });
  return { store, engine, runs, ticket, delivered, draws, advance: (ms: number) => (now += ms), keys };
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
  describe("没有断点（design §无断点的工单与人工队列）", () => {
    it("不选代表、不共用结论：对得上抽奖的每人单独排查，各自按自己的结果答复", async () => {
      const { engine, store, runs, ticket } = setup({ a: "NONE", b: "NONE", c: "NONE" });
      for (const u of ["a", "b", "c"]) await engine.attach(ticket(u));
      expect(runs.map((r) => r.rep.userId)).toEqual(["a", "b", "c"]);
      expect(runs.every((r) => r.solo !== undefined)).toBe(true);
      const g = (await store.getGroup((await store.getMember("tk-a"))!.incidentKey, "NONE"))!;
      expect(g.repTicketId).toBeNull();
      expect((await store.getMember("tk-a"))!.status).toBe("SOLO");
      expect((await store.getMember("tk-a"))!.runId).toBe("run-1");

      await engine.onRunFinished("run-1", { status: "DONE", report: report("NO_ISSUE", { expectedCode: "QUOTA_LOCK_FALLBACK" }) });
      await engine.onRunFinished("run-2", { status: "DONE", report: report("INCONCLUSIVE") });
      await engine.onRunFinished("run-3", { status: "DONE", report: report("ROOT_CAUSE_FOUND") });
      const a = (await store.getMember("tk-a"))!;
      expect(a.status).toBe("ANSWERED");
      expect(a.expectedCode).toBe("QUOTA_LOCK_FALLBACK");
      expect((await store.getMember("tk-b"))!.status).toBe("MANUAL");
      const c = (await store.getMember("tk-c"))!;
      expect(c.status).toBe("MANUAL");
      expect(c.result).toContain("分歧");
      // b 拿不准，不连带 a、c
      expect((await store.getGroup(a.incidentKey, "NONE"))!.conclusion).toBeNull();
    });

    it("时间窗里没有抽奖记录：不排查、不当代表，请用户在那次抽奖上反馈；带了抽奖时间的照样排查", async () => {
      const { engine, store, runs, ticket, draws } = setup({ a: "NONE", b: "NONE" });
      draws.set("a", false);
      draws.set("b", false);
      await engine.attach(ticket("a"));
      await engine.attach(ticket("b", "RESULT_WRONG", "2026-12-07T09:50:00Z"));
      expect((await store.getMember("tk-a"))!.status).toBe("NEED_DRAW");
      expect((await store.getMember("tk-b"))!.status).toBe("SOLO");
      expect(runs.map((r) => r.rep.userId)).toEqual(["b"]);
    });

    it("每个 incident 每小时单独排查有上限，超出的转人工；过了一小时额度恢复", async () => {
      const keys = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`u${i}`, "NONE"]));
      const { engine, store, runs, ticket, advance } = setup(keys, { soloPerHour: 3 });
      for (const u of ["u0", "u1", "u2", "u3"]) await engine.attach(ticket(u));
      expect(runs).toHaveLength(3);
      expect((await store.getMember("tk-u3"))!.status).toBe("MANUAL");
      advance(61 * 60_000);
      // 安静超过 30 分钟会开新的 incident；这里只看额度：同一 incident 内重新处理
      await store.updateMember("tk-u3", { status: "PENDING" });
      await engine.process((await store.getMember("tk-u3"))!);
      expect((await store.getMember("tk-u3"))!.status).toBe("SOLO");
    });

    it("读订单失败不下结论：留在队列里下一轮再试", async () => {
      const { engine, store, runs, ticket, draws } = setup({ a: "NONE" });
      draws.set("a", null);
      await expect(engine.attach(ticket("a"))).rejects.toThrow();
      expect((await store.getMember("tk-a"))!.status).toBe("PENDING");
      draws.set("a", true);
      const r = await engine.verifierTick(5);
      expect(r.processed).toBe(1);
      expect(runs).toHaveLength(1);
    });

    it("单独排查没跑完也只影响他自己", async () => {
      const { engine, store, ticket } = setup({ a: "NONE", b: STUCK });
      await engine.attach(ticket("a"));
      await engine.attach(ticket("b"));
      await engine.onRunFinished("run-1", { status: "FAILED", report: null });
      expect((await store.getMember("tk-a"))!.status).toBe("MANUAL");
      expect((await store.getMember("tk-b"))!.status).toBe("GROUPED");
    });
  });

  describe("概率类投诉（design §工作流③ 概率类投诉）", () => {
    const prob = (t: TicketIn, text = "抽了十几次都是谢谢参与，这概率不对吧"): TicketIn => ({ ...t, ticketText: `用户 ${t.userId} 在活动 100301 反馈：${text}`, claim: text });
    // 配置 60/30/9/1，n=1000；deviated 时二等奖只出了一半
    const dist = (deviated: boolean, n = 1000) => async () => ({
      dataAsOf: "2026-12-07T10:00:00Z",
      activityId: "100301",
      sampled: n,
      excluded: 0,
      cells: [
        { awardId: "101", configuredRate: 0.6, drawn: deviated ? (n * 0.75) : n * 0.6 },
        { awardId: "102", configuredRate: 0.3, drawn: deviated ? n * 0.15 : n * 0.3 },
        { awardId: "103", configuredRate: 0.09, drawn: n * 0.09 },
        { awardId: "104", configuredRate: 0.01, drawn: n * 0.01 },
      ],
    });

    it("没有断点的概率质疑：代码直接答复，不起排查、不调模型", async () => {
      const { engine, store, runs, ticket } = setup({ a: "NONE" });
      await engine.attach(prob(ticket("a")));
      const a = (await store.getMember("tk-a"))!;
      expect(a.status).toBe("ANSWERED");
      expect(a.expectedCode).toBe("PROBABILITY_NORMAL");
      expect(runs).toHaveLength(0);
    });

    it("嘴上说概率、其实提到没到账：照旧单独排查", async () => {
      const { engine, store, runs, ticket } = setup({ a: "NONE" });
      await engine.attach(prob(ticket("a"), "概率太低就算了，抽中的 50 积分还没到账"));
      expect((await store.getMember("tk-a"))!.status).toBe("SOLO");
      expect(runs).toHaveLength(1);
    });

    it("有断点的概率质疑：按组排查，不走模板", async () => {
      const { engine, store, runs, ticket } = setup({ a: STUCK });
      await engine.attach(prob(ticket("a")));
      expect((await store.getMember("tk-a"))!.status).toBe("GROUPED");
      expect(runs).toHaveLength(1);
    });

    it("突发时分布正常：记下检验结果，继续模板答复", async () => {
      const { engine, store, runs, ticket } = setup({ a: "NONE", b: "NONE" }, { port: { getDrawDistribution: dist(false) } });
      await engine.attach(prob(ticket("a")));
      const key = (await store.getMember("tk-a"))!.incidentKey;
      const r = await engine.onBurst(key);
      expect(r?.verdict).toBe("NORMAL");
      expect((await store.getIncident(key))!.probCheck).toBe("NORMAL");
      await engine.attach(prob(ticket("b")));
      expect((await store.getMember("tk-b"))!.status).toBe("ANSWERED");
      expect(runs).toHaveLength(0);
    });

    it("突发时分布偏离：之前的模板答复转人工，最近一个起高优先级排查，之后的恢复逐人排查", async () => {
      const { engine, store, runs, ticket, advance } = setup({ a: "NONE", b: "NONE", c: "NONE" }, { port: { getDrawDistribution: dist(true) } });
      await engine.attach(prob(ticket("a")));
      advance(60_000);
      await engine.attach(prob(ticket("b")));
      const key = (await store.getMember("tk-a"))!.incidentKey;
      const r = await engine.onBurst(key);
      expect(r?.verdict).toBe("DEVIATED");
      const inc = (await store.getIncident(key))!;
      expect(inc.probCheck).toBe("DEVIATED");
      expect(inc.probCheckDetail).toContain("102");
      expect((await store.getMember("tk-a"))!.status).toBe("MANUAL");
      expect((await store.getMember("tk-b"))!.status).toBe("SOLO");
      expect(runs).toHaveLength(1);
      expect(runs[0]!.rep.userId).toBe("b");
      expect(runs[0]!.priority).toBe("high");
      await engine.attach(prob(ticket("c")));
      expect((await store.getMember("tk-c"))!.status).toBe("SOLO");
    });

    it("样本不足：不下结论，下次突发再查；查过正常或偏离的不重复查", async () => {
      let n = 100;
      const calls: number[] = [];
      const port = {
        getDrawDistribution: async () => {
          calls.push(n);
          return dist(false, n)();
        },
      };
      const { engine, store, ticket } = setup({ a: "NONE" }, { port });
      await engine.attach(prob(ticket("a")));
      const key = (await store.getMember("tk-a"))!.incidentKey;
      expect((await engine.onBurst(key))?.verdict).toBe("INSUFFICIENT");
      n = 1000;
      expect((await engine.onBurst(key))?.verdict).toBe("NORMAL");
      expect(await engine.onBurst(key)).toBeNull();
      expect(calls).toEqual([100, 1000]);
    });

    it("系统报错的突发不做分布检验", async () => {
      const port = { getDrawDistribution: async () => { throw new Error("不该调"); } };
      const { engine, store, ticket } = setup({ a: "NONE" }, { port });
      await engine.attach(ticket("a", "SYSTEM_ERROR"));
      const key = (await store.getMember("tk-a"))!.incidentKey;
      expect(await engine.onBurst(key)).toBeNull();
    });
  });
});
