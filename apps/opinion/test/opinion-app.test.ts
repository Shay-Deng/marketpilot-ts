import type { IncidentEvent, OpinionClassification, OpinionLabel, OpinionTextIn } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { TextConsumer } from "../src/consumer.js";
import { type IncidentSink, OpinionDetector } from "../src/detector.js";
import { MemoryOpinionStore } from "../src/store.js";

const M = 60_000;
const T0 = 1_000_000 * M;

function fakeRepo() {
  const opened: string[] = [];
  const closed: string[] = [];
  const repo: IncidentSink = {
    representative: async (_a, label, from) => ({ textId: `t${from}`, userId: `rep_${label}`, text: "奖品没到账", at: new Date(from).toISOString(), hasDraw: true }) as never,
    openIncident: async (i) => {
      opened.push(i.key);
      return true;
    },
    touchIncident: async () => undefined,
    closeIncident: async (k) => void closed.push(k),
  };
  return { repo, opened, closed };
}

async function fill(store: MemoryOpinionStore, act: string, label: OpinionLabel, minuteMs: number, users: number, participants = 2000) {
  store.setParticipants(act, minuteMs, participants);
  await store.record(Array.from({ length: users }, (_, i) => ({ activityId: act, label, userId: `u${minuteMs}_${i}`, atMs: minuteMs + 1000, fresh: true, level: "RULE" })));
}

describe("突发检测任务", () => {
  it("未到账突发：只开一个事件、只触发一次 RCA；影响人数翻倍再触发一次复查", async () => {
    const store = new MemoryOpinionStore();
    const { repo, opened } = fakeRepo();
    const events: IncidentEvent[] = [];
    const det = new OpinionDetector({ store, repo, emit: async (e) => void events.push(e), alert: async () => undefined, graceMs: 5_000 });
    // 过去 60 分钟每分钟 2 人投诉
    for (let m = 0; m < 60; m++) await fill(store, "100301", "NOT_RECEIVED", T0 + m * M, 2);
    const burst = [60, 70, 70, 150, 160];
    for (const [i, n] of burst.entries()) {
      const w = T0 + (60 + i) * M;
      await fill(store, "100301", "NOT_RECEIVED", w, n);
      // 窗口结束 + 宽限后算；同一时刻多算几次也不会重复开事件
      await det.tick(w + M + 6_000);
      await det.tick(w + M + 7_000);
    }
    expect(opened).toHaveLength(1);
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    expect(events[0]).toMatchObject({ activityId: "100301", label: "NOT_RECEIVED", sampleUserId: "rep_NOT_RECEIVED", sampleHasDraw: true });
    // 开事件时的去重影响人数是两个窗口合计
    expect(events[0]!.affected).toBe(130);
  });

  it("攻略外传突发：开事件、推告警，不触发 RCA", async () => {
    const store = new MemoryOpinionStore();
    const { repo, opened } = fakeRepo();
    const events: IncidentEvent[] = [];
    const alerts: Record<string, unknown>[] = [];
    const det = new OpinionDetector({ store, repo, emit: async (e) => void events.push(e), alert: async (a) => void alerts.push(a) });
    for (let i = 0; i < 2; i++) {
      const w = T0 + i * M;
      await fill(store, "100301", "EXPLOIT_LEAK", w, 60, 0);
      await det.tick(w + M + 6_000);
    }
    expect(opened).toHaveLength(1);
    expect(events).toEqual([]);
    expect(alerts[0]).toMatchObject({ kind: "OPINION_BURST", label: "EXPLOIT_LEAK" });
  });

  it("小基数：每分钟 3 人，不开事件", async () => {
    const store = new MemoryOpinionStore();
    const { repo, opened } = fakeRepo();
    const det = new OpinionDetector({ store, repo, emit: async () => undefined, alert: async () => undefined });
    for (let i = 0; i < 3; i++) {
      await fill(store, "100301", "NOT_RECEIVED", T0 + i * M, 3, 0);
      await det.tick(T0 + (i + 1) * M + 6_000);
    }
    expect(opened).toEqual([]);
  });

  it("安静 30 分钟后关闭事件", async () => {
    const store = new MemoryOpinionStore();
    const { repo, closed } = fakeRepo();
    const det = new OpinionDetector({ store, repo, emit: async () => undefined, alert: async () => undefined });
    for (let i = 0; i < 2; i++) {
      await fill(store, "100301", "SYSTEM_ERROR", T0 + i * M, 80, 0);
      await det.tick(T0 + (i + 1) * M + 6_000);
    }
    // 没有新文本：靠"进行中事件"集合继续算，直到关闭
    for (let i = 2; i < 40; i++) await det.tick(T0 + (i + 1) * M + 6_000);
    expect(closed).toHaveLength(1);
    expect(store.open.size).toBe(0);
  });
});

describe("文本流消费者", () => {
  const msg = (t: Partial<OpinionTextIn> & { textId: string }) =>
    JSON.stringify({ source: "SIM", activityId: "100301", userId: "u1", text: "奖品没到账", at: new Date(T0).toISOString(), hasDraw: false, ...t });

  it("坏消息确认丢弃；分类后落库、计数、确认；重投的不重复计条数", async () => {
    const acked: string[] = [];
    const queue = [
      [
        { id: "1", data: msg({ textId: "txt-a", userId: "u1" }) },
        { id: "2", data: "{不是 json" },
        { id: "3", data: msg({ textId: "txt-b", userId: "u2", text: "说不上来" }) },
      ],
      [{ id: "4", data: msg({ textId: "txt-a", userId: "u1" }) }],
    ];
    const seen = new Set<string>();
    const store = new MemoryOpinionStore();
    const c = new TextConsumer({
      source: { read: async () => queue.shift() ?? [], ack: async (ids) => void acked.push(...ids) },
      classifier: {
        classify: async (texts: string[]) =>
          texts.map((t): OpinionClassification => (t.includes("没到账") ? { label: "NOT_RECEIVED", level: "RULE", confidence: 1, detail: "", suspicious: false } : { label: null, level: "NONE", confidence: 0, detail: "", suspicious: false })),
      },
      repo: {
        insertTexts: async (rows) => {
          const fresh = new Set<string>();
          for (const r of rows) {
            if (seen.has(r.t.textId)) continue;
            fresh.add(r.t.textId);
            seen.add(r.t.textId);
          }
          return fresh;
        },
      },
      store,
    });
    await c.pollOnce();
    await c.pollOnce();
    expect(acked.sort()).toEqual(["1", "2", "3", "4"]);
    expect(c.stats.bad).toBe(1);
    expect(c.stats.levels).toEqual({ RULE: 1, NONE: 1 });
    // 待人工的不计数；重投的 a 只算 1 人、条数 1
    const [w] = await store.series("100301", "NOT_RECEIVED", T0, T0);
    expect(w!.affected).toBe(1);
    expect([...store.counts.values()]).toEqual([1]);
  });

  it("分类出错：不确认，等重投", async () => {
    const acked: string[] = [];
    const c = new TextConsumer({
      source: { read: async () => [{ id: "1", data: msg({ textId: "txt-a" }) }], ack: async (ids) => void acked.push(...ids) },
      classifier: {
        classify: async () => {
          throw new Error("boom");
        },
      },
      repo: { insertTexts: async () => new Set() },
      store: new MemoryOpinionStore(),
    });
    await c.pollOnce();
    expect(acked).toEqual([]);
    expect(c.stats.failures).toBe(1);
  });
});
