import type { MemberRow } from "@marketpilot/triage";
import type { PgIncidentStore, RunRepo, TicketRow } from "@marketpilot/worker";
import { describe, expect, it } from "vitest";
import { faqReply, ticketIdOf, ticketReply } from "../src/feedback.js";

// 抽奖页反馈（design.md §无断点的工单与人工队列）：同一次抽奖只算一张工单；转人工要有人接，人工答复优先

const T = Date.parse("2026-12-07T10:00:30Z");

function ticket(p: Partial<TicketRow> = {}): TicketRow {
  return {
    ticketId: "tk_1",
    source: "RAFFLE",
    userId: "guest_a",
    activityId: "100301",
    content: "今天 10:00:12 抽奖抽到了「随机积分」，感觉结果不对",
    category: "RESULT",
    drawAt: "2026-12-07T10:00:12Z",
    drawAwardId: "101",
    reportedAt: "2026-12-07T10:00:30Z",
    createdBy: "raffle:guest_a",
    status: "ROUTED",
    label: "RESULT_WRONG",
    signals: null,
    extract: null,
    runId: null,
    incidentKey: "inc_1",
    reply: null,
    repliedBy: null,
    repliedAt: null,
    error: null,
    createdAt: "2026-12-07T10:00:30Z",
    triagedAt: "2026-12-07T10:00:31Z",
    ...p,
  };
}

function member(p: Partial<MemberRow> = {}): MemberRow {
  return {
    incidentKey: "inc_1",
    ticketId: "tk_1",
    userId: "guest_a",
    activityId: "100301",
    rank: 2,
    status: "MANUAL",
    groupKey: "NONE",
    kind: "NONE",
    orderId: null,
    awardId: null,
    ticketText: "x",
    claim: "x",
    reportedAt: "2026-12-07T10:00:30Z",
    drawAt: null,
    drawAwardId: null,
    mismatches: 0,
    cardId: null,
    result: null,
    runId: null,
    soloAt: null,
    expectedCode: null,
    updatedAt: "2026-12-07T10:00:31Z",
    ...p,
  };
}

const deps = (m: MemberRow | null, group: { conclusion: string; expectedCode: string | null } | null = null) => ({
  runs: { get: async () => null } as unknown as Pick<RunRepo, "get">,
  store: { getMember: async () => m, getGroup: async () => group } as unknown as PgIncidentStore,
});

describe("工单号", () => {
  it("带了抽奖记录引用：同一次抽奖只算一张，正文改了、隔了几分钟也一样", () => {
    const draw = { activityId: "100301", ref: 1_765_101_612_000 };
    expect(ticketIdOf("guest_a", "结果不对", T, draw)).toBe(ticketIdOf("guest_a", "再问一次：结果不对吧", T + 5 * 60_000, draw));
    expect(ticketIdOf("guest_a", "结果不对", T, draw)).not.toBe(ticketIdOf("guest_a", "结果不对", T, { ...draw, ref: draw.ref + 700 }));
    expect(ticketIdOf("guest_a", "结果不对", T, draw)).not.toBe(ticketIdOf("guest_b", "结果不对", T, draw));
  });

  it("没带引用：同一个人一分钟内同样的内容只算一张", () => {
    expect(ticketIdOf("guest_a", "结果不对", T)).toBe(ticketIdOf("guest_a", "结果不对", T + 10_000));
    expect(ticketIdOf("guest_a", "结果不对", T)).not.toBe(ticketIdOf("guest_a", "结果不对", T + 60_000));
  });
});

describe("给用户的答复", () => {
  it("转人工：状态是已转人工，不承诺会联系；人工答复后以答复为准", async () => {
    const r = await ticketReply(ticket(), deps(member()));
    expect(r.state).toBe("MANUAL");
    expect(r.reply).not.toContain("联系你");
    const answered = await ticketReply(ticket({ reply: "已核实，这次抽奖结果正常。", repliedBy: "客服", status: "ANSWERED" }), deps(member()));
    expect(answered).toEqual({ state: "ANSWERED", reply: "已核实，这次抽奖结果正常。" });
  });

  it("分诊失败转人工；人工答复同样优先", async () => {
    expect((await ticketReply(ticket({ status: "FAILED" }), deps(null))).state).toBe("MANUAL");
    expect((await ticketReply(ticket({ status: "ANSWERED", reply: "人工答复" }), deps(null))).reply).toBe("人工答复");
  });

  it("无断点的单独排查按他自己的结果答复，不看组", async () => {
    const r = await ticketReply(ticket(), deps(member({ status: "ANSWERED", expectedCode: "QUOTA_LOCK_FALLBACK" }), { conclusion: "MANUAL", expectedCode: null }));
    expect(r.reply).toContain("解锁");
  });

  it("对不上抽奖记录：请用户在那一次抽奖上反馈", async () => {
    const r = await ticketReply(ticket({ drawAt: null }), deps(member({ status: "NEED_DRAW" })));
    expect(r.reply).toContain("对结果有疑问");
  });

  it("规则里找不到答案：已转人工", () => {
    const r = faqReply({ status: "DONE", report: { mode: "NO_MATCH" } } as never);
    expect(r.state).toBe("MANUAL");
    expect(r.reply).not.toContain("联系你");
  });
});
