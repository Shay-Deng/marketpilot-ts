import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { FakeReadPort, loadOntologyYaml } from "@marketpilot/adapter-fake";
import { MockModel } from "@marketpilot/agents-rca";
import type { RunEvent } from "@marketpilot/contracts";
import { BreakerRegistry, type ModelGateway } from "@marketpilot/harness";
import { loadOntology } from "@marketpilot/operators";
import { generateDataset, PgFakeStore } from "@marketpilot/simulator";
import { executeRun, initTelemetry, migrate, ModelLedger, RunQueue, RunRepo, setupCheckpointer } from "@marketpilot/worker";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type GatewayConfig } from "../src/app.js";
import { EventHub } from "../src/event-hub.js";

// gateway 端到端集成测试（plan.md M7 / M8 验收）：需要 dev compose 的 Postgres 和 Redis

const DATABASE_URL = process.env["DATABASE_URL"] ?? "postgres://mp:mp_dev_only@127.0.0.1:5432/marketpilot";
const REDIS_URL = process.env["REDIS_URL"] ?? "redis://127.0.0.1:6380";
const exporter = new InMemorySpanExporter();
const telemetry = initTelemetry("e2e", { exporter });
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
const redis = new Redis(REDIS_URL);
const hub = new EventHub(DATABASE_URL);
const baseConfig: GatewayConfig = { inviteCodes: [], sessionSecret: "test", secureCookie: false, rateLimitPerMin: 1000, heartbeatMs: 200, ssePollMs: 1000 };
const apps: FastifyInstance[] = [];

async function makeApp(config: Partial<GatewayConfig> = {}, ledger = new ModelLedger(pool, { inputPer1k: 0, outputPer1k: 0 }, null)) {
  const app = buildApp({ pool, redis, hub, ledger, modelName: "mock", config: { ...baseConfig, ...config } });
  await app.listen({ host: "127.0.0.1", port: 0 });
  apps.push(app);
  return { app, base: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}

beforeAll(async () => {
  await migrate(pool);
  await setupCheckpointer(pool);
  await new PgFakeStore(pool).ensureSchema();
  await new RunQueue(redis).ensureGroup();
  await hub.start();
});
afterAll(async () => {
  for (const a of apps) await a.close();
  await hub.stop();
  redis.disconnect();
  await pool.end();
  await telemetry.shutdown();
});

// 慢一点的 Mock 模型，留出断开 SSE 的时间
function slowModel(ms: number): ModelGateway {
  const inner = new MockModel();
  return {
    async call(req) {
      await new Promise((r) => setTimeout(r, ms));
      return inner.call(req);
    },
  };
}

function workerDeps(ds: ReturnType<typeof generateDataset>, delayMs = 150) {
  return {
    pool,
    owner: `test-worker-${randomUUID().slice(0, 6)}`,
    ontology: loadOntology(loadOntologyYaml()),
    breakers: new BreakerRegistry(),
    modelFor: () => slowModel(delayMs),
    portFor: async () => ({ port: new FakeReadPort(ds), reportedAt: ds.dataAsOf }),
    deltaFlushMs: 50,
  };
}

// 读 SSE，直到满足 stop 条件或流结束
async function readSse(url: string, lastEventId: number | null, stop: (e: RunEvent) => boolean): Promise<RunEvent[]> {
  const ctl = new AbortController();
  const res = await fetch(url, { headers: lastEventId ? { "last-event-id": String(lastEventId) } : {}, signal: ctl.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const out: RunEvent[] = [];
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split("\n").find((l) => l.startsWith("data: "));
        if (!data) continue;
        const e = JSON.parse(data.slice(6)) as RunEvent;
        out.push(e);
        if (stop(e)) {
          ctl.abort();
          return out;
        }
      }
    }
  } catch (err) {
    if (!ctl.signal.aborted) throw err;
  }
  return out;
}

async function inject(base: string, scenario = "F1", headers: Record<string, string> = {}) {
  const r = await fetch(`${base}/demo/inject`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ scenario, seed: 7 }) });
  return (await r.json()) as { datasetId: string; ticketText: string };
}

async function submit(base: string, ds: { datasetId: string; ticketText: string }, key = `e2e-${randomUUID()}`, headers: Record<string, string> = {}) {
  return fetch(`${base}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ agent: "rca", idempotencyKey: key, input: { ticketText: ds.ticketText }, datasetId: ds.datasetId }),
  });
}

describe("gateway 端到端", () => {
  it("POST /runs 幂等：同一个幂等键返回同一个 run", async () => {
    const { base } = await makeApp();
    const ds = await inject(base);
    const key = `idem-${randomUUID()}`;
    const a = (await (await submit(base, ds, key)).json()) as { runId: string; deduplicated: boolean };
    const b = (await (await submit(base, ds, key)).json()) as { runId: string; deduplicated: boolean };
    expect(a.deduplicated).toBe(false);
    expect(b).toMatchObject({ runId: a.runId, deduplicated: true });
  });

  it("SSE 中途断开后带 Last-Event-ID 重连：事件不丢不重；同一个 run 的所有 span 共用一个 traceId", async () => {
    exporter.reset();
    const { base } = await makeApp();
    const injected = await inject(base);
    const res = (await (await submit(base, injected)).json()) as { runId: string; traceId: string };
    const ds = generateDataset({ scenario: "F1", seed: 7, users: 200 });
    // 在测试进程里当 worker 跑（不经过队列，直接带上 run 记录里的 traceparent）
    const running = executeRun(workerDeps(ds), res.runId);

    const url = `${base}/runs/${res.runId}/events`;
    const first = await readSse(url, null, (e) => e.seq >= 5);
    expect(first.at(-1)!.seq).toBe(5);
    const rest = await readSse(url, 5, (e) => e.type === "run.completed");
    expect(await running).toBe("DONE");

    const seqs = [...first, ...rest].map((e) => e.seq);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(rest[0]!.seq).toBe(6);
    expect(rest.at(-1)!.type).toBe("run.completed");

    // 续传位置在终态之后：直接结束，不挂起
    const tail = await readSse(url, seqs.length, () => false);
    expect(tail).toEqual([]);

    const spans = exporter.getFinishedSpans();
    const names = new Set(spans.map((s) => s.name.split(".")[0]));
    expect([...names]).toEqual(expect.arrayContaining(["POST /runs", "rca", "node", "tool", "model"]));
    const traceIds = new Set(spans.filter((s) => s.attributes["run.id"] === res.runId || s.name !== "POST /runs").map((s) => s.spanContext().traceId));
    expect([...traceIds]).toEqual([res.traceId]);
  }, 30_000);

  it("邀请码：没有 cookie 返回 401；登录后可以访问", async () => {
    const { base } = await makeApp({ inviteCodes: ["demo-2026"] });
    expect((await fetch(`${base}/demo/scenarios`)).status).toBe(401);
    expect((await fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "wrong" }) })).status).toBe(401);
    const login = await fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "demo-2026" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    expect((await fetch(`${base}/demo/scenarios`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/healthz/ready`)).status).toBe(200);
    // Caddy forward_auth 用的检查接口：底座子站点只在已登录时放行
    expect((await fetch(`${base}/auth/check`)).status).toBe(401);
    expect((await fetch(`${base}/auth/check`, { headers: { cookie } })).status).toBe(204);
  });

  it("两级权限：普通邀请码只能用抽奖页接口，排查台接口 403；员工码都能用", async () => {
    const { base } = await makeApp({ inviteCodes: ["user-2026"], staffCodes: ["staff-2026"] });
    const login = async (code: string) => {
      const r = await fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
      return { cookie: r.headers.get("set-cookie")!.split(";")[0]!, role: ((await r.json()) as { role: string }).role };
    };
    const user = await login("user-2026");
    const staff = await login("staff-2026");
    expect([user.role, staff.role]).toEqual(["user", "staff"]);
    expect((await fetch(`${base}/runs`, { headers: { cookie: user.cookie } })).status).toBe(403);
    expect((await fetch(`${base}/runs`, { headers: { cookie: staff.cookie } })).status).toBe(200);
    // 监控的 forward_auth 要员工权限，抽奖页登录即可
    expect((await fetch(`${base}/auth/check?role=staff`, { headers: { cookie: user.cookie } })).status).toBe(401);
    expect((await fetch(`${base}/auth/check`, { headers: { cookie: user.cookie } })).status).toBe(204);
    expect((await fetch(`${base}/auth/check?role=staff`, { headers: { cookie: staff.cookie } })).status).toBe(204);
    // 用户反馈：提交后只能看到状态和答复；别人的用户 ID 查不到
    const fb = await fetch(`${base}/raffle/feedback`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: user.cookie },
      body: JSON.stringify({ userId: "guest_e2e01", content: `抽到的结果不对 ${randomUUID().slice(0, 6)}` }),
    });
    expect(fb.status).toBe(202);
    const v = (await fb.json()) as Record<string, unknown>;
    // 只有自己写的内容、针对的抽奖、状态和答复：没有分诊信号、排查过程
    expect(Object.keys(v).sort()).toEqual(["content", "createdAt", "deduplicated", "drawAt", "drawAwardId", "feedbackId", "kind", "reply", "state"]);
    expect(v["state"]).toBe("PROCESSING");
    expect((await fetch(`${base}/raffle/feedback/${String(v["feedbackId"])}?userId=guest_e2e01`, { headers: { cookie: user.cookie } })).status).toBe(200);
    expect((await fetch(`${base}/raffle/feedback/${String(v["feedbackId"])}?userId=guest_other`, { headers: { cookie: user.cookie } })).status).toBe(404);
    // 从抽奖记录点进来的反馈带上"多少秒之前"，换算成服务器时间的 drawAt，排查只看这一次
    const fb2 = await fetch(`${base}/raffle/feedback`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: user.cookie },
      body: JSON.stringify({ userId: "guest_e2e01", content: `这次抽奖不对 ${randomUUID().slice(0, 6)}`, drawAgoSec: 30 }),
    });
    const id2 = String(((await fb2.json()) as Record<string, unknown>)["feedbackId"]);
    // 同一次抽奖（同一个抽奖记录引用）只算一张工单：换个说法再提，返回原来那张
    const ref = Date.now() - 20_000;
    const once = async (content: string) =>
      (await (
        await fetch(`${base}/raffle/feedback`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: user.cookie },
          body: JSON.stringify({ userId: "guest_e2e01", content, drawAgoSec: 20, drawRef: ref }),
        })
      ).json()) as Record<string, unknown>;
    const first = await once(`第一次说 ${randomUUID().slice(0, 6)}`);
    const again = await once(`换个说法 ${randomUUID().slice(0, 6)}`);
    expect(again["feedbackId"]).toBe(first["feedbackId"]);
    expect(again["deduplicated"]).toBe(true);
    // 反馈先落成工单，由 worker 入口分诊；员工看得到用户原话、针对的抽奖和处理状态，普通用户 403
    const t = (await (await fetch(`${base}/tickets/${id2}`, { headers: { cookie: staff.cookie } })).json()) as Record<string, unknown>;
    expect(t["source"]).toBe("RAFFLE");
    expect(String(t["content"])).toMatch(/^这次抽奖不对/);
    expect(Math.abs(Date.now() - 30_000 - Date.parse(String(t["drawAt"])))).toBeLessThan(5_000);
    expect((t["userReply"] as { state: string }).state).toBe("PROCESSING");
    expect((await fetch(`${base}/tickets/${id2}`, { headers: { cookie: user.cookie } })).status).toBe(403);
    // 工单列表、incident 只给员工
    expect((await fetch(`${base}/incidents`, { headers: { cookie: user.cookie } })).status).toBe(403);
  });

  it("配了 cookie 域名：登录 cookie 带 Domain，子域名共用", async () => {
    const { base } = await makeApp({ inviteCodes: ["demo-2026"], cookieDomain: "demo.example.com" });
    const login = await fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "demo-2026" }) });
    expect(login.headers.get("set-cookie")).toContain("Domain=demo.example.com");
  });

  it("每日模型预算为 0：提交 run 返回友好提示", async () => {
    const { base } = await makeApp({}, new ModelLedger(pool, { inputPer1k: 0, outputPer1k: 0 }, 0));
    const ds = await inject(base);
    const r = await submit(base, ds);
    expect(r.status).toBe(429);
    expect(((await r.json()) as { message: string }).message).toContain("额度");
  });

  it("按 IP 限流：超过每分钟次数返回 429", async () => {
    const { base } = await makeApp({ rateLimitPerMin: 2 });
    await redis.del(...(await redis.keys("rl:inject:*")));
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await fetch(`${base}/demo/inject`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "F3" }) })).status);
    expect(codes).toEqual([200, 200, 429]);
    await redis.del(...(await redis.keys("rl:inject:*")));
  });
});

describe("队列", () => {
  it("提交后消息进入 Redis Stream，带 traceparent", async () => {
    const { base } = await makeApp();
    const ds = await inject(base);
    const res = (await (await submit(base, ds)).json()) as { runId: string; traceId: string };
    const q = new RunQueue(redis);
    let msg = await q.next("test-consumer", 500);
    // 跳过之前用例留下的消息
    while (msg && msg.runId !== res.runId) {
      await q.ack(msg.id);
      msg = await q.next("test-consumer", 500);
    }
    expect(msg?.traceparent?.split("-")[1]).toBe(res.traceId);
    await q.ack(msg!.id);
    const run = await new RunRepo(pool).get(res.runId);
    expect(run?.status).toBe("QUEUED");
  });
});
