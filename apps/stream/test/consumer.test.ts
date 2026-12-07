import type { RiskChangePage, RiskSignalPort } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import type { RedisOp } from "../src/aggregator.js";
import { type MessageSource, StreamConsumer, type StreamMessage } from "../src/consumer.js";
import { RiskList } from "../src/risk-list.js";

const msg = (id: string, rows: Array<[string, number, string]>, bornMs?: number): StreamMessage => ({
  messageId: id,
  body: Buffer.from(
    JSON.stringify({
      database: "big_market_01",
      table: "user_award_record_000",
      type: "INSERT",
      data: rows.map(([u, a, t]) => ({ user_id: u, activity_id: "100301", award_id: String(a), order_id: `${id}-${u}`, award_time: t })),
    }),
  ),
  ...(bornMs === undefined ? {} : { bornTimestamp: new Date(bornMs) }),
});

class FakeSource implements MessageSource<StreamMessage> {
  queue: StreamMessage[][] = [];
  acked: string[] = [];
  async receive(): Promise<StreamMessage[]> {
    return this.queue.shift() ?? [];
  }
  async ack(m: StreamMessage): Promise<void> {
    this.acked.push(m.messageId);
  }
}

const log = { info: () => undefined, warn: () => undefined };
const deps = { isRisk: () => false, costOf: () => 10 };

describe("消费循环", () => {
  it("刷 Redis 成功后才确认；坏消息不确认", async () => {
    let now = 0;
    const src = new FakeSource();
    const written: RedisOp[][] = [];
    const c = new StreamConsumer({ source: src, write: async (ops) => void written.push([...ops]), deps, log, now: () => now });
    src.queue.push([msg("m1", [["u1", 101, "2026-12-07 08:00:01"]]), { messageId: "bad", body: Buffer.from("{oops") }]);
    await c.step();
    // 还没到 1 秒刷新间隔：没写、没确认
    expect(written).toHaveLength(0);
    expect(src.acked).toEqual([]);
    now = 1_000;
    src.queue.push([msg("m2", [["u2", 101, "2026-12-07 08:00:02"]])]);
    await c.step();
    expect(written).toHaveLength(1);
    expect(written[0]!.find((o) => o.op === "hincrby" && o.field === "101:d")).toMatchObject({ by: 2 });
    expect(src.acked).toEqual(["m1", "m2"]);
    expect(c.stats).toMatchObject({ messages: 3, events: 2, badMessages: 1, acked: 2 });
  });

  it("空轮询时把攒着的刷掉（低流量下不用等满 1 秒间隔）", async () => {
    const src = new FakeSource();
    const written: RedisOp[][] = [];
    const c = new StreamConsumer({ source: src, write: async (ops) => void written.push([...ops]), deps, log, now: () => 0 });
    src.queue.push([msg("m1", [["u1", 101, "2026-12-07 08:00:01"]])]);
    await c.step();
    expect(written).toHaveLength(0);
    await c.step();
    expect(written).toHaveLength(1);
    expect(src.acked).toEqual(["m1"]);
  });

  it("刷 Redis 失败：这一批不确认、本地累加丢掉，重投后只算一次", async () => {
    let now = 0;
    let fail = true;
    const src = new FakeSource();
    const written: RedisOp[][] = [];
    const c = new StreamConsumer({
      source: src,
      write: async (ops) => {
        if (fail) throw new Error("redis down");
        written.push([...ops]);
      },
      deps,
      log,
      now: () => now,
      options: { flushIntervalMs: 0 },
    });
    const m = msg("m1", [["u1", 101, "2026-12-07 08:00:01"]]);
    src.queue.push([m]);
    await c.step();
    expect(src.acked).toEqual([]);
    expect(c.stats.flushFailures).toBe(1);
    // 不可见时间到期后重投同一条消息
    fail = false;
    now = 31_000;
    src.queue.push([m]);
    await c.step();
    expect(src.acked).toEqual(["m1"]);
    expect(written[0]!.find((o) => o.op === "hincrby" && o.field === "101:d")).toMatchObject({ by: 1 });
  });

  it("累加超过上限提前刷；堆积超过 2 分钟降级、恢复后取消", async () => {
    const now = 10_000_000;
    const src = new FakeSource();
    const written: RedisOp[][] = [];
    const c = new StreamConsumer({ source: src, write: async (ops) => void written.push([...ops]), deps, log, now: () => now, options: { maxPending: 2 } });
    src.queue.push([msg("a", [["u1", 101, "2026-12-07 08:00:01"]], now - 150_000), msg("b", [["u2", 101, "2026-12-07 08:00:01"]], now - 150_000)]);
    await c.step();
    expect(written).toHaveLength(1);
    expect(c.stats.degraded).toBe(true);
    expect(c.stats.lagMs).toBe(150_000);
    src.queue.push([msg("c", [["u3", 101, "2026-12-07 08:00:01"]], now - 1_000)]);
    await c.step();
    expect(c.stats.degraded).toBe(false);
  });
});

describe("本地风险名单", () => {
  it("按 seq 增量同步；撤销、过期移除；条目到期当场判否", async () => {
    let now = Date.parse("2026-12-07T10:00:00Z");
    const pages: RiskChangePage[] = [
      {
        changes: [
          { seq: 1, subjectType: "ACCOUNT", subjectValue: "g1", scene: "MARKETING", op: "UPSERT", riskLevel: "HIGH", riskLabels: ["GANG.MEMBER"], gangId: "G", status: "ACTIVE", expireAt: "2026-12-07T10:05:00Z", version: 1, changedAt: "2026-12-07T09:00:00Z" },
          { seq: 2, subjectType: "ACCOUNT", subjectValue: "n1", scene: "MARKETING", op: "UPSERT", riskLevel: "MEDIUM_HIGH", riskLabels: ["NETWORK.PROXY"], gangId: null, status: "ACTIVE", expireAt: null, version: 1, changedAt: "2026-12-07T09:00:00Z" },
        ],
        nextSeq: 2,
        latestSeq: 3,
        dataAsOf: "2026-12-07T10:00:00Z",
      },
      {
        changes: [{ seq: 3, subjectType: "ACCOUNT", subjectValue: "g2", scene: "ALL", op: "UPSERT", riskLevel: "HIGH", riskLabels: ["DEVICE.EMULATOR"], gangId: null, status: "ACTIVE", expireAt: null, version: 1, changedAt: "2026-12-07T09:00:00Z" }],
        nextSeq: 3,
        latestSeq: 3,
        dataAsOf: "2026-12-07T10:00:00Z",
      },
      {
        changes: [{ seq: 4, subjectType: "ACCOUNT", subjectValue: "g2", scene: "ALL", op: "REVOKE", riskLevel: "HIGH", riskLabels: ["DEVICE.EMULATOR"], gangId: null, status: "REVOKED", expireAt: null, version: 2, changedAt: "2026-12-07T10:01:00Z" }],
        nextSeq: 4,
        latestSeq: 4,
        dataAsOf: "2026-12-07T10:01:00Z",
      },
    ];
    const calls: number[] = [];
    const port = {
      listChanges: async (since: number) => {
        calls.push(since);
        return pages.shift() ?? { changes: [], nextSeq: since, latestSeq: since, dataAsOf: "2026-12-07T10:02:00Z" };
      },
    } as unknown as RiskSignalPort;
    const list = new RiskList(port, () => now);
    expect(await list.sync()).toBe(3);
    expect(calls).toEqual([0, 2]);
    expect(list.isRisk("g1")).toBe(true);
    expect(list.isRisk("g2")).toBe(true);
    // 只有网络标签的不算风险账号
    expect(list.isRisk("n1")).toBe(false);
    await list.sync();
    expect(list.isRisk("g2")).toBe(false);
    expect(list.seq).toBe(4);
    // 到期的条目在过期变更拉到之前就判否
    now = Date.parse("2026-12-07T10:06:00Z");
    expect(list.isRisk("g1")).toBe(false);
  });
});

describe("活动画像", () => {
  it("累加前先取回没缓存的活动画像，新活动第一批的成本也算对", async () => {
    const src = new FakeSource();
    const written: RedisOp[][] = [];
    const known = new Set<string>();
    const c = new StreamConsumer({
      source: src,
      write: async (ops) => void written.push([...ops]),
      deps: {
        isRisk: () => false,
        costOf: (a) => (known.has(a) ? 3000 : 0),
        prepare: async (ids) => {
          for (const a of ids) known.add(a);
        },
      },
      log,
      now: () => 0,
      options: { flushIntervalMs: 0 },
    });
    src.queue.push([msg("m1", [["u1", 107, "2026-12-07 08:00:01"]])]);
    await c.step();
    expect(written[0]!.find((o) => o.op === "hincrby" && o.field === "107:c")).toMatchObject({ by: 3000 });
  });
});
