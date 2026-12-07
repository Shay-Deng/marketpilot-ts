import type { IncidentEvent } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { handleIncidentEvent, releaseIncidentClaim, type TriggerDeps } from "../src/incident-trigger.js";

// 舆情 → RCA 的触发（design §不重复触发）：SET NX 抢占，同一 incident 的同一次触发只建一个 run；run 失败放掉抢占

function fakeRedis() {
  const kv = new Map<string, string>();
  return {
    kv,
    async set(k: string, v: string, ...args: (string | number)[]) {
      if (args.includes("NX") && kv.has(k)) return null;
      if (args.includes("XX") && !kv.has(k)) return null;
      kv.set(k, v);
      return "OK";
    },
    async get(k: string) {
      return kv.get(k) ?? null;
    },
    async del(k: string) {
      return kv.delete(k) ? 1 : 0;
    },
  };
}

const ev = (seq: 1 | 2): IncidentEvent => ({
  incidentKey: "inc_0123456789abcdef01234567",
  seq,
  activityId: "100301",
  label: "NOT_RECEIVED",
  affected: 130,
  sampleUserId: "u1",
  sampleText: "奖品没到账",
  sampleAt: new Date().toISOString(),
  sampleHasDraw: true,
});

describe("舆情触发 RCA", () => {
  it("同一次触发只建一个 run；复查（seq 2）再建一个；run 失败后可以重建", async () => {
    const redis = fakeRedis();
    let n = 0;
    const created: unknown[] = [];
    const deps = {
      redis: redis as never,
      runs: {
        create: async (req: unknown) => {
          created.push(req);
          return { run: { runId: `run_${++n}` }, deduplicated: false } as never;
        },
        markEnqueued: async () => undefined,
      },
      queue: { enqueue: async () => undefined },
      pool: { query: async () => ({ rows: [] }) } as never,
      owner: "w1",
      log: () => undefined,
    } as unknown as TriggerDeps;
    expect(await handleIncidentEvent(deps, ev(1))).toBe("run_1");
    expect(await handleIncidentEvent(deps, ev(1))).toBeNull();
    expect(await handleIncidentEvent(deps, ev(2))).toBe("run_2");
    expect(created).toHaveLength(2);
    expect(created[0]).toMatchObject({ agent: "rca", idempotencyKey: "incident-inc_0123456789abcdef01234567-1", input: { userId: "u1", activityId: "100301", incidentKey: "inc_0123456789abcdef01234567" } });

    // run_1 失败：只放掉它自己的抢占
    await releaseIncidentClaim(redis as never, "run_1", "inc_0123456789abcdef01234567");
    expect(await handleIncidentEvent(deps, ev(1))).toBe("run_3");
    expect(await handleIncidentEvent(deps, ev(2))).toBeNull();
  });

  it("建 run 失败：放掉抢占并抛错（消息不确认，等重投）", async () => {
    const redis = fakeRedis();
    const deps = {
      redis: redis as never,
      runs: {
        create: async () => {
          throw new Error("db down");
        },
        markEnqueued: async () => undefined,
      },
      queue: { enqueue: async () => undefined },
      pool: { query: async () => ({ rows: [] }) } as never,
      owner: "w1",
      log: () => undefined,
    } as unknown as TriggerDeps;
    await expect(handleIncidentEvent(deps, ev(1))).rejects.toThrow("db down");
    expect(redis.kv.size).toBe(0);
  });
});
