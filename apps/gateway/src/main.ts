import { randomBytes } from "node:crypto";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentAdapterClient, BigMarketOps } from "@marketpilot/adapter-big-market";
import { loadOntologyYaml } from "@marketpilot/adapter-fake";
import { loadOntology } from "@marketpilot/operators";
import { kbModelsFromEnv } from "@marketpilot/knowledge";
import { PgSampleStore } from "@marketpilot/opinion";
import { endpointsFromEnv } from "@marketpilot/harness";
import { mockModelFor, runSuite, summarize } from "@marketpilot/eval";
import { PgFakeStore } from "@marketpilot/simulator";
import { createKnowledge, createModelFactory, initTelemetry, migrate, ModelLedger, RUN_GROUP, RUN_STREAM, RunQueue } from "@marketpilot/worker";
import { Redis } from "ioredis";
import pg from "pg";
import { buildApp } from "./app.js";
import { CheckFailed, createDeepProbe, type DeepCheck, diskCheck, modelCheck } from "./deep-health.js";
import { EventHub } from "./event-hub.js";

// gateway 进程入口

try {
  process.loadEnvFile(join(fileURLToPath(new URL(".", import.meta.url)), "../../../.env"));
} catch {
  // 容器里直接用环境变量
}

const env = process.env;
const telemetry = initTelemetry("marketpilot-gateway");
const databaseUrl = env["DATABASE_URL"] ?? "postgres://mp:mp_dev_only@127.0.0.1:5432/marketpilot";
const pool = new pg.Pool({ connectionString: databaseUrl, max: 20 });
const redis = new Redis(env["REDIS_URL"] ?? "redis://127.0.0.1:6379", { maxRetriesPerRequest: 3 });

await migrate(pool);
await new PgFakeStore(pool).ensureSchema();
await new RunQueue(redis).ensureGroup();
const hub = new EventHub(databaseUrl);
await hub.start();

const ledger = ModelLedger.fromEnv(pool, env);
const models = createModelFactory(env, ledger);
const inviteCodes = (env["INVITE_CODES"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// 员工码（客服 / 运营）：能进 Agent 排查台；配了它之后 INVITE_CODES 只能进底座抽奖页
const staffCodes = (env["STAFF_CODES"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
let ready = true;
// 真实底座：AGENT_ADAPTER_URL 指向 Java agent-adapter；审批票据密钥 AGENT_TICKET_SECRET 只配在 gateway
const adapter = AgentAdapterClient.fromEnv(env);
const realBase = adapter ? { client: adapter, ticketSecret: env["AGENT_TICKET_SECRET"] ?? "" } : null;

// 深度健康检查：数据库、Redis、worker 在不在、底座（经 agent-adapter）、模型密钥
const deepChecks: DeepCheck[] = [
  { name: "postgres", required: true, run: async () => void (await pool.query("SELECT 1")) },
  { name: "redis", required: true, run: async () => void (await redis.ping()) },
  // 余量低于 DISK_MIN_FREE_GB（默认 3G）报警
  diskCheck(Number(env["DISK_MIN_FREE_GB"] ?? 3) * 1024 ** 3, statfs),
  {
    name: "worker",
    required: true,
    run: async () => {
      // worker 每 2 秒阻塞读一次队列，Redis 会刷新它的 idle；30 秒内有动静就算活着
      const rows = (await redis.xinfo("CONSUMERS", RUN_STREAM, RUN_GROUP)) as unknown[][];
      const alive = rows.some((r) => {
        const o: Record<string, unknown> = {};
        for (let i = 0; i + 1 < r.length; i += 2) o[String(r[i])] = r[i + 1];
        return String(o["name"]).startsWith("worker-") && Number(o["idle"]) < 30_000;
      });
      if (!alive) throw new CheckFailed("没有在线的 worker");
    },
  },
];
if (adapter) {
  const ops = new BigMarketOps(adapter);
  deepChecks.push({
    name: "base",
    required: true,
    run: async () => {
      const h = await ops.health();
      if (!h.baseMysql || !h.redis) throw new CheckFailed("底座数据库或 Redis 不可用");
      if (h.sendAwardConsumers < 1) throw new CheckFailed("发奖消息没有消费者");
    },
  });
}
const modelEps = endpointsFromEnv(env);
if (modelEps) {
  deepChecks.push(modelCheck("model", true, modelEps.primary));
  if (modelEps.fallback) deepChecks.push(modelCheck("model_fallback", false, modelEps.fallback));
}
const deepProbe = createDeepProbe(deepChecks);

// 知识库（plan-phase2.md M14）：gateway 只查和收确认的结案；全量入库由 worker 做（这里的 /kb/reindex 也能手动触发）
const knowledge =
  env["KB_ENABLED"] === "false"
    ? null
    : createKnowledge(pool, env, {
        fetchJson: adapter ? (p) => adapter.request("GET", p, undefined, 30_000) : null,
        ontology: loadOntology(loadOntologyYaml()),
        log: (msg, extra) => app.log.info(extra ?? {}, msg),
      });

// 舆情（plan-phase2.md M15）：人工复核的文本进第 2 级样本库，要和舆情进程用同一个向量模型
const opinionEmbedder = kbModelsFromEnv(env).embedder;

const app = buildApp({
  pool,
  knowledge,
  opinionSamples: { store: new PgSampleStore(pool), embedder: opinionEmbedder },
  opinionStream: env["OPINION_ENABLED"] !== "false",
  redis,
  hub,
  ledger,
  modelName: models.name,
  isReady: () => ready,
  realBase,
  copilotEnabled: env["COPILOT_ENABLED"] === "true",
  deepProbe,
  config: {
    inviteCodes,
    staffCodes,
    // 没配 SESSION_SECRET 时每次启动随机生成：重启后需要重新输入邀请码
    sessionSecret: env["SESSION_SECRET"] || randomBytes(32).toString("hex"),
    secureCookie: env["COOKIE_SECURE"] === "1",
    ...(env["COOKIE_DOMAIN"] ? { cookieDomain: env["COOKIE_DOMAIN"] } : {}),
    showcase: Object.fromEntries(
      [
        ["raffle", env["RAFFLE_URL"]],
        ["erp", env["ERP_URL"]],
        ["grafana", env["GRAFANA_URL"]],
      ].filter(([, v]) => v),
    ),
    rateLimitPerMin: Number(env["RATE_LIMIT_PER_MIN"] ?? 10),
    heartbeatMs: Number(env["SSE_HEARTBEAT_MS"] ?? 15_000),
    ssePollMs: Number(env["SSE_POLL_MS"] ?? 5_000),
  },
});

// 评测页总要有数据：最近 24 小时没有评测结果时，用 Mock 模型跑一次 quick 评测（约 0.1 秒）
async function ensureEvalReport(): Promise<void> {
  const r = await pool.query("SELECT 1 FROM eval_report WHERE created_at > now() - interval '24 hours' LIMIT 1");
  if (r.rowCount) return;
  const results = await runSuite({ n: 1, modelFor: mockModelFor([]) });
  const summary = summarize(results);
  const cases = results.map((x) => ({ caseId: x.caseId, run: x.run, expected: x.expected, verdict: x.verdict, stage: x.stage, correct: x.correct, steps: x.steps, confidence: x.confidence }));
  await pool.query("INSERT INTO eval_report (mode, passed, summary) VALUES ($1, $2, $3)", ["quick", summary.passed, JSON.stringify({ at: new Date().toISOString(), model: "mock", n: 1, ...summary, cases })]);
}
await ensureEvalReport().catch((err) => app.log.warn({ err }, "初始化评测结果失败"));

await app.listen({ host: env["HOST"] ?? "0.0.0.0", port: Number(env["PORT"] ?? 3000) });
app.log.info({ model: models.name, invite: inviteCodes.length > 0, realBase: adapter?.baseUrl ?? null }, "gateway 已启动");

async function shutdown(): Promise<void> {
  if (!ready) return;
  // readiness 先置为未就绪，给负载均衡几秒摘流量；已建立的 SSE 连接断开后客户端会带 Last-Event-ID 重连
  ready = false;
  await new Promise((r) => setTimeout(r, Number(env["SHUTDOWN_GRACE_MS"] ?? 2000)));
  await app.close();
  await hub.stop();
  redis.disconnect();
  await pool.end();
  await telemetry.shutdown().catch(() => undefined);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
