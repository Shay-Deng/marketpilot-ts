import type { MarketingReadPort, RcaReport } from "@marketpilot/contracts";
import type { BreakResult, ChainSnapshot, Ontology } from "@marketpilot/operators";
import { IncidentEngine, type MemberRow, type StartRcaRequest } from "@marketpilot/triage";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgIncidentStore } from "../src/db/incidents.js";
import { migrate } from "../src/db/migrate.js";
import { TicketRepo } from "../src/db/tickets.js";

// 归并的 Postgres 存储（design.md §工作流③ 归并、§核心表）：并发挂靠的顺序号、代表抢占只成功一次、
//   200 人之外进后台核对队列、补发卡每张 ≤ 50 人；工单表的领取（SKIP LOCKED）

const DATABASE_URL = process.env["DATABASE_URL"] ?? "postgres://mp:mp_dev_only@127.0.0.1:5432/marketpilot";
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 12 });
// 每次跑用一个新的活动 ID，不和别的数据混
const ACT = String(Date.now());

const STUCK = "S7|S7.task_completes_within_T|AWARD_TASK_STUCK";
const LOCK = "S4|S4.fallback_has_reason|QUOTA_LOCK_FALLBACK";

function brOf(key: string, orderId: string): BreakResult {
  const [stage, invariantId, code] = key.split("|") as [never, string, string];
  const finding = { invariantId, stage, code, at: "2026-12-07T09:50:00Z", orderId, detail: "x", refs: [] };
  return code.endsWith("FALLBACK") ? { kind: "EXPECTED", finding: { ...finding, explanation: "预期" }, uncheckedStages: [] } : { kind: "FAULT", finding, otherFindings: [], uncheckedStages: [] };
}
const snapOf = (orderId: string) =>
  ({
    awardRecords: [{ orderId, awardId: "102", at: "2026-12-07T09:50:00Z", state: "CREATE", isFallback: false }],
    tasks: [{ taskId: `t-${orderId}`, orderId, awardId: "102", createdAt: "2026-12-07T09:50:00Z", updatedAt: "2026-12-07T09:50:00Z", state: "CREATE", retryCount: 0 }],
  }) as unknown as ChainSnapshot;

beforeAll(async () => {
  await migrate(pool);
});
afterAll(async () => {
  await pool.query("DELETE FROM ticket_incident WHERE activity_id = $1", [ACT]);
  await pool.query("DELETE FROM ticket WHERE activity_id = $1", [ACT]);
  await pool.end();
});

describe("归并（Postgres）", () => {
  it("并发挂靠 260 人：顺序号不重复、同一分组键只起一次代表排查、200 人之外后台核对、补发卡 ≤ 50 人", async () => {
    const store = new PgIncidentStore(pool);
    const runs: StartRcaRequest[] = [];
    const keyOf = (u: string) => (Number(u.slice(1)) % 26 === 0 ? LOCK : STUCK);
    const engine = new IncidentEngine({
      store,
      ontology: {} as Ontology,
      port: {} as MarketingReadPort,
      options: { cardWaitMs: 0 },
      startRca: async (r) => {
        runs.push(r);
        return `run_${ACT}_${runs.length}`;
      },
      inspect: async (m: MemberRow) => ({ br: brOf(keyOf(m.userId), `o-${m.userId}`), snap: snapOf(`o-${m.userId}`) }),
    });
    const users = Array.from({ length: 260 }, (_, i) => `u${String(i + 1).padStart(4, "0")}`);
    // 10 路并发挂靠
    for (let i = 0; i < users.length; i += 10) {
      await Promise.all(
        users.slice(i, i + 10).map((u) =>
          engine.attach({
            ticketId: `tk_${ACT}_${u}`,
            userId: u,
            activityId: ACT,
            label: "RESULT_WRONG",
            ticketText: `用户 ${u} 在活动 ${ACT} 反馈：没到账`,
            claim: "没到账",
            reportedAt: new Date().toISOString(),
            drawAt: null,
            drawAwardId: null,
          }),
        ),
      );
    }
    const inc = await store.openIncidentFor(ACT, "RESULT_WRONG", new Date(Date.now() - 60_000).toISOString());
    expect(inc).not.toBeNull();
    const all = await store.membersOf(inc!.incidentKey);
    expect(all).toHaveLength(260);
    expect(new Set(all.map((m) => m.rank)).size).toBe(260);
    // 只有前 200 人当场分组
    expect(all.filter((m) => m.status === "PENDING").every((m) => m.rank > 200)).toBe(true);
    expect(runs.map((r) => r.groupKey).sort()).toEqual([LOCK, STUCK].sort());

    const report = (verdict: RcaReport["verdict"]) =>
      ({ verdict, evidence: [], confidence: "high", actions: verdict === "ROOT_CAUSE_FOUND" ? [{ type: "REISSUE_AWARD", risk: "high", needsApproval: true }] : [], unknowns: [] }) as unknown as RcaReport;
    await engine.onRunFinished(`run_${ACT}_${runs.findIndex((r) => r.groupKey === STUCK) + 1}`, { status: "DONE", report: report("ROOT_CAUSE_FOUND") });
    await engine.onRunFinished(`run_${ACT}_${runs.findIndex((r) => r.groupKey === LOCK) + 1}`, { status: "DONE", report: report("NO_ISSUE") });
    // 后台核对：200 人之外每拍 5 人
    for (let i = 0; i < 40; i++) await engine.verifierTick(5);
    await engine.flushCards(true);

    const after = await store.membersOf(inc!.incidentKey);
    const stuck = after.filter((m) => m.groupKey === STUCK);
    const lock = after.filter((m) => m.groupKey === LOCK);
    expect(stuck.length + lock.length).toBe(260);
    expect(stuck.every((m) => m.status === "CARDED" && m.awardId === "102")).toBe(true);
    expect(lock.every((m) => m.status === "ANSWERED")).toBe(true);
    const cards = await pool.query<{ card_id: string; n: string }>("SELECT card_id, count(*) AS n FROM incident_member WHERE incident_key = $1 AND card_id IS NOT NULL GROUP BY card_id", [inc!.incidentKey]);
    expect(cards.rows.every((c) => Number(c.n) <= 50)).toBe(true);
    expect(cards.rows.reduce((s, c) => s + Number(c.n), 0)).toBe(stuck.length);
  });

  it("工单领取：两个 worker 并发领，不会领到同一张", async () => {
    const repo = new TicketRepo(pool);
    for (let i = 0; i < 20; i++) {
      await repo.create({
        ticketId: `tk_${ACT}_claim_${i}`,
        source: "SIM",
        userId: `c${i}`,
        activityId: ACT,
        content: "没到账",
        category: "AUTO",
        drawAt: null,
        drawAwardId: null,
        reportedAt: new Date().toISOString(),
        createdBy: "test",
      });
    }
    const dup = await repo.create({ ticketId: `tk_${ACT}_claim_0`, source: "SIM", userId: "c0", activityId: ACT, content: "没到账", category: "AUTO", drawAt: null, drawAwardId: null, reportedAt: new Date().toISOString(), createdBy: "test" });
    expect(dup.deduplicated).toBe(true);
    const [a, b] = await Promise.all([repo.claim("w1", 500), repo.claim("w2", 500)]);
    const mine = [...a, ...b].filter((t) => t.activityId === ACT).map((t) => t.ticketId);
    expect(new Set(mine).size).toBe(mine.length);
    expect(mine.length).toBe(20);
  });
  it("无断点逐人单独排查：run 找得回组员、每小时额度按 incident 计；转人工进人工队列，人工答复后出队", async () => {
    const store = new PgIncidentStore(pool);
    const repo = new TicketRepo(pool);
    const act = `${ACT}9`;
    const runs: StartRcaRequest[] = [];
    const engine = new IncidentEngine({
      store,
      ontology: {} as Ontology,
      port: {} as MarketingReadPort,
      options: { soloPerHour: 2 },
      startRca: async (r) => {
        runs.push(r);
        return `run_${act}_solo_${runs.length}`;
      },
      inspect: async (m: MemberRow) => ({ br: { kind: "NONE", uncheckedStages: [] }, snap: { orders: [{ orderId: `o-${m.userId}` }] } as unknown as ChainSnapshot }),
    });
    for (const u of ["n1", "n2", "n3"]) {
      const ticketId = `tk_${act}_${u}`;
      await repo.create({ ticketId, source: "SIM", userId: u, activityId: act, content: "结果不对", category: "AUTO", drawAt: null, drawAwardId: null, reportedAt: new Date().toISOString(), createdBy: "test" });
      const m = await engine.attach({ ticketId, userId: u, activityId: act, label: "RESULT_WRONG", ticketText: "x", claim: "x", reportedAt: new Date().toISOString(), drawAt: null, drawAwardId: null });
      await pool.query("UPDATE ticket SET status = 'ROUTED', label = 'RESULT_WRONG', incident_key = $2 WHERE ticket_id = $1", [ticketId, m.incidentKey]);
    }
    expect(runs.every((r) => r.solo)).toBe(true);
    expect(runs).toHaveLength(2);
    const n1 = (await store.getMember(`tk_${act}_n1`))!;
    expect(n1.status).toBe("SOLO");
    expect((await store.memberByRun(`run_${act}_solo_1`))!.ticketId).toBe(n1.ticketId);
    expect(await store.countSolo(n1.incidentKey, new Date(Date.now() - 3_600_000).toISOString())).toBe(2);
    expect((await store.getMember(`tk_${act}_n3`))!.status).toBe("MANUAL");

    await engine.onRunFinished(`run_${act}_solo_2`, { status: "DONE", report: { verdict: "INCONCLUSIVE", evidence: [], confidence: "low", actions: [], unknowns: [] } as unknown as RcaReport });
    const queue = (await repo.manualQueue(500)).filter((t) => t.activityId === act).map((t) => t.ticketId).sort();
    expect(queue).toEqual([`tk_${act}_n2`, `tk_${act}_n3`]);
    await repo.manualReply(`tk_${act}_n3`, "已人工核实", "客服");
    expect((await repo.manualQueue(500)).filter((t) => t.activityId === act).map((t) => t.ticketId)).toEqual([`tk_${act}_n2`]);
    const t3 = (await repo.get(`tk_${act}_n3`))!;
    expect(t3.repliedBy).toBe("客服");
    expect(t3.reply).toBe("已人工核实");
    await pool.query("DELETE FROM ticket_incident WHERE activity_id = $1", [act]);
    await pool.query("DELETE FROM ticket WHERE activity_id = $1", [act]);
  });
});
