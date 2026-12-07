import { describe, expect, it } from "vitest";
import { Aggregator, keys, parseBucket } from "../src/aggregator.js";
import { parseBaseTime, parseFlatMessage } from "../src/flat-message.js";

// Canal 扁平消息的样子：值全是字符串，一条消息可能带多行
function flat(rows: Array<Record<string, string>>, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ database: "big_market_01", table: "user_award_record_002", type: "INSERT", isDdl: false, es: 1, data: rows, ...extra });
}
const row = (userId: string, awardId: number, time: string, orderId = `o_${userId}_${awardId}_${time}`) => ({
  id: "1",
  user_id: userId,
  activity_id: "100301",
  strategy_id: "100006",
  order_id: orderId,
  award_id: String(awardId),
  award_title: "x",
  award_time: time,
  award_state: "create",
});

describe("Canal 扁平消息", () => {
  it("底座时间按 +08:00 解释成事件时间", () => {
    expect(parseBaseTime("2026-12-07 08:00:05")).toBe(Date.parse("2026-12-07T00:00:05Z"));
  });

  it("中奖记录表的 INSERT 解析成抽奖事件，一条消息多行", () => {
    const r = parseFlatMessage(flat([row("u1", 101, "2026-12-07 08:00:05"), row("u2", 104, "2026-12-07 08:00:06")]));
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) throw new Error();
    expect(r.events.map((e) => [e.userId, e.awardId, e.atMs])).toEqual([
      ["u1", 101, Date.parse("2026-12-07T00:00:05Z")],
      ["u2", 104, Date.parse("2026-12-07T00:00:06Z")],
    ]);
  });

  it("发奖状态更新、别的表、DDL 都忽略（照常确认）", () => {
    expect(parseFlatMessage(flat([row("u1", 101, "2026-12-07 08:00:05")], { type: "UPDATE" }))).toEqual({ ok: true, events: [] });
    expect(parseFlatMessage(flat([row("u1", 101, "2026-12-07 08:00:05")], { table: "raffle_activity_order_001" }))).toEqual({ ok: true, events: [] });
    expect(parseFlatMessage(flat([], { isDdl: true, type: "ALTER", data: null }))).toEqual({ ok: true, events: [] });
  });

  it("坏消息返回错误：不确认，重投超过上限进死信", () => {
    expect(parseFlatMessage("not json")).toMatchObject({ ok: false });
    expect(parseFlatMessage(JSON.stringify({ hello: 1 }))).toMatchObject({ ok: false });
    expect(parseFlatMessage(flat([{ ...row("u1", 101, "2026-12-07 08:00:05"), award_id: "abc" }]))).toMatchObject({ ok: false });
    expect(parseFlatMessage(flat([{ ...row("u1", 101, "2026-12-07 08:00:05"), award_time: "昨天" }]))).toMatchObject({ ok: false });
  });
});

describe("本地预聚合", () => {
  const t0 = Date.parse("2026-12-07T00:00:00Z");
  const ev = (userId: string, awardId: number, offsetMs: number) => ({ orderId: `${userId}-${offsetMs}`, userId, activityId: "100301", awardId, atMs: t0 + offsetMs });
  const deps = { isRisk: (u: string) => u.startsWith("risk"), costOf: (_a: string, awardId: number) => (awardId === 104 ? 2000 : 50) };

  it("按事件时间落 10 秒桶，每个字段一次 HINCRBY，风险账号另记累计中奖", () => {
    const agg = new Aggregator(deps);
    agg.add(ev("u1", 101, 1_000));
    agg.add(ev("u2", 101, 9_999));
    agg.add(ev("risk1", 104, 3_000));
    agg.add(ev("risk1", 101, 12_000));
    expect(agg.size).toBe(4);
    const ops = agg.drain();
    expect(agg.size).toBe(0);
    const b0 = keys.bucket("100301", t0);
    const b1 = keys.bucket("100301", t0 + 10_000);
    expect(ops).toContainEqual({ op: "hincrby", key: b0, field: "101:d", by: 2 });
    expect(ops).toContainEqual({ op: "hincrby", key: b0, field: "101:c", by: 100 });
    expect(ops).toContainEqual({ op: "hincrby", key: b0, field: "104:r", by: 1 });
    expect(ops).toContainEqual({ op: "hincrby", key: b1, field: "101:r", by: 1 });
    expect(ops).toContainEqual({ op: "expire", key: b0, seconds: 86_400 });
    expect(ops).toContainEqual({ op: "hincrby", key: keys.riskWins("100301"), field: "104", by: 1 });
    expect(ops).toContainEqual({ op: "pfadd", key: keys.uv("100301", t0), members: ["u1", "u2", "risk1"] });
    expect(ops).toContainEqual({ op: "zadd-max", key: keys.activities(), member: "100301", score: t0 + 12_000 });
    // 热 key 被预聚合：1000 次抽奖落在同一个桶、同一个奖品，只有 1 次 HINCRBY
    for (let i = 0; i < 1000; i++) agg.add(ev(`u${i}`, 101, 1_000));
    expect(agg.drain().filter((o) => o.op === "hincrby").length).toBe(2);
  });

  it("积压降级时不做参与人数统计，计数照常", () => {
    const agg = new Aggregator(deps);
    agg.add(ev("u1", 101, 1_000), true);
    const ops = agg.drain();
    expect(ops.some((o) => o.op === "pfadd")).toBe(false);
    expect(ops.some((o) => o.op === "hincrby")).toBe(true);
  });

  it("读回桶 Hash", () => {
    expect(parseBucket({ "101:d": "3", "101:c": "150", "104:d": "1", "104:r": "1" })).toEqual(
      new Map([
        [101, { draws: 3, costFen: 150, riskDraws: 0 }],
        [104, { draws: 1, costFen: 0, riskDraws: 1 }],
      ]),
    );
  });
});
