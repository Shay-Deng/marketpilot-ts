import type { MarketingReadPort } from "@marketpilot/contracts";
import type { Ontology } from "@marketpilot/operators";
import { describe, expect, it } from "vitest";
import { BurstWatcher, IncidentEngine, MemoryIncidentStore, MemoryTicketCounter, MINUTE } from "../src/index.js";

// 计数与突发（design §工作流③）：去重投诉人数，10 分钟滑动窗口，连续 2 次满足才告警；突发只打标记、提优先级

const T0 = Date.parse("2026-12-07T10:00:00Z");

describe("BurstWatcher", () => {
  it("10 分钟里 60 人投诉没到账：连续 2 分钟满足后告警一次，incident 打上突发标记", async () => {
    const store = new MemoryIncidentStore();
    const counter = new MemoryTicketCounter();
    let now = T0;
    const engine = new IncidentEngine({
      store,
      ontology: {} as Ontology,
      port: {} as MarketingReadPort,
      now: () => new Date(now),
      startRca: async () => "run-1",
      inspect: async () => ({ br: { kind: "NONE", uncheckedStages: [] }, snap: { orders: [] } as never }),
    });
    const alerts: string[] = [];
    const watcher = new BurstWatcher({ counter, store, onAlert: (a) => void alerts.push(a.incidentKey) });
    // 一个用户提 3 张只算 1 人
    for (let i = 0; i < 3; i++) await counter.record("100301", "RESULT_WRONG", "same", now);
    for (let i = 0; i < 60; i++) {
      const u = `u${i}`;
      await counter.record("100301", "RESULT_WRONG", u, now + i * 1000);
      await engine.attach({ ticketId: `t${i}`, userId: u, activityId: "100301", label: "RESULT_WRONG", ticketText: "x", claim: "x", reportedAt: new Date(now).toISOString(), drawAt: null, drawAwardId: null });
    }
    now += 2 * MINUTE;
    expect(await watcher.tick(now)).toHaveLength(0);
    now += MINUTE;
    const r = await watcher.tick(now);
    expect(r).toHaveLength(1);
    expect(r[0]!.decision.distinct).toBe(61);
    expect([...store.incidents.values()][0]!.burst).toBe(true);
    now += MINUTE;
    expect(await watcher.tick(now)).toHaveLength(0);
    expect(alerts).toHaveLength(1);
  });

  it("规则看不懂不做突发检测", async () => {
    const counter = new MemoryTicketCounter();
    for (let i = 0; i < 80; i++) await counter.record("100301", "RULES_CONFUSED", `u${i}`, T0);
    const watcher = new BurstWatcher({ counter, store: new MemoryIncidentStore() });
    await watcher.tick(T0 + 2 * MINUTE);
    expect(await watcher.tick(T0 + 3 * MINUTE)).toHaveLength(0);
  });
});
