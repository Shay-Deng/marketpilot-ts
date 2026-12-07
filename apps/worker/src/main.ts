import { createServer } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentAdapterClient,
  BigMarketAcquisitionPort,
  BigMarketCommandPort,
  BigMarketCopilotPort,
  BigMarketRiskBatchPort,
  BigMarketRiskSignalPort,
  createBigMarketReadPort,
} from "@marketpilot/adapter-big-market";
import { FakeReadPort, loadOntologyYaml } from "@marketpilot/adapter-fake";
import { BreakerRegistry } from "@marketpilot/harness";
import { loadOntology } from "@marketpilot/operators";
import { PgFakeStore } from "@marketpilot/simulator";
import { Redis } from "ioredis";
import pg from "pg";
import { log, runContext } from "./context.js";
import { migrate } from "./db/migrate.js";
import { RunRepo } from "./db/runs.js";
import { type ExecutorDeps, executeRun } from "./executor.js";
import { setupCheckpointer } from "./fenced-checkpointer.js";
import { incidentTriggerLoop, releaseIncidentClaim } from "./incident-trigger.js";
import { createKnowledge } from "./knowledge.js";
import { createModelFactory, ModelLedger } from "./models.js";
import { RunQueue } from "./queue.js";
import { opinionSamplePort } from "./risk-opinion.js";
import { riskTriggerLoop } from "./risk-trigger.js";
import { initTelemetry } from "./telemetry.js";

// worker 进程（plan.md M7 / M8）：从 Redis Stream 领 run → 持租约执行 → reaper 补投丢失的 run；
// 收到 SIGTERM：readiness 置为未就绪 → 停止领新 run → 正在跑的 run 停在当前节点并让出租约 → 重新入队给别的 worker

try {
  process.loadEnvFile(join(fileURLToPath(new URL(".", import.meta.url)), "../../../.env"));
} catch {
  // 容器里直接用环境变量
}

const env = process.env;
const owner = env["WORKER_ID"] ?? `worker-${hostname()}-${process.pid}`;
const concurrency = Number(env["WORKER_CONCURRENCY"] ?? 4);
const telemetry = initTelemetry("marketpilot-worker");
const pool = new pg.Pool({ connectionString: env["DATABASE_URL"], max: concurrency * 3 + 4 });
const redis = new Redis(env["REDIS_URL"] ?? "redis://127.0.0.1:6379", { maxRetriesPerRequest: null });
const queue = new RunQueue(redis);
const runs = new RunRepo(pool);
const fakeStore = new PgFakeStore(pool);

await migrate(pool);
await setupCheckpointer(pool);
await fakeStore.ensureSchema();
await queue.ensureGroup();

// 真实底座：配置了 AGENT_ADAPTER_URL 才启用；没带数据集的 run 走它
const adapter = AgentAdapterClient.fromEnv(env);
const bigMarketPort = adapter ? createBigMarketReadPort(adapter) : null;
// Copilot 只接真实底座：读配置走 agent-adapter，写配置走命令网关（验票 + 幂等）
const copilotPorts = adapter ? { config: new BigMarketCopilotPort(adapter), commands: new BigMarketCommandPort(adapter) } : null;
// 风控研判（plan-phase2.md M16）：只读端口；舆情样本直接查本库的 opinion_text
const riskPorts =
  adapter && bigMarketPort
    ? {
        batch: new BigMarketRiskBatchPort(adapter),
        signal: new BigMarketRiskSignalPort(adapter),
        acquisition: new BigMarketAcquisitionPort(adapter),
        read: bigMarketPort,
        opinion: opinionSamplePort(pool),
      }
    : null;

const ledger = ModelLedger.fromEnv(pool, env);
const models = createModelFactory(env, ledger);
const ontology = loadOntology(loadOntologyYaml());

// 知识库（plan-phase2.md M14）：KB_ENABLED=false 时整体关掉
const knowledge =
  env["KB_ENABLED"] === "false"
    ? null
    : createKnowledge(pool, env, { fetchJson: adapter ? (p) => adapter.request("GET", p, undefined, 30_000) : null, ontology, log: (m, e) => log(m, e) });
async function kbBootstrap(): Promise<void> {
  if (!knowledge) return;
  const started = Date.now();
  const stats = await knowledge.bootstrap();
  log("知识库入库完成", { ...stats, ms: Date.now() - started });
  // 有知识源失败（多半是向量接口抖动）：一分钟后再试一次，不等下一轮定时刷新
  if (stats["failed"]) setTimeout(() => void kbBootstrap().catch((err) => log("知识库入库失败", { err: String(err) })), 60_000).unref();
}
// 启动时入库不阻塞领 run；失败只记日志（检索时库里有什么用什么）
void kbBootstrap().catch((err) => log("知识库入库失败", { err: String(err) }));
const kbRefresh = knowledge && adapter ? setInterval(() => void kbBootstrap().catch((err) => log("知识库刷新失败", { err: String(err) })), Number(env["KB_RULES_REFRESH_MS"] ?? 600_000)) : null;

const deps: ExecutorDeps = {
  pool,
  owner,
  ontology,
  breakers: new BreakerRegistry(),
  modelFor: (run) => models.modelFor(run.runId, run.agent),
  copilotFor: () => copilotPorts,
  riskPorts,
  ...(knowledge ? { knowledge: { port: knowledge.port, rcaTool: env["KB_RCA_TOOL"] !== "off", refreshRules: (id: string) => knowledge.refreshRules(id) } } : {}),
  portFor: async (run) => {
    if (!run.datasetId) {
      if (!bigMarketPort) throw new Error("没有配置真实底座（AGENT_ADAPTER_URL），只能排查仿真数据集");
      return { port: bigMarketPort };
    }
    const ds = await fakeStore.load(run.datasetId);
    if (!ds) throw new Error(`仿真数据集 ${run.datasetId} 不存在或已过期`);
    return { port: new FakeReadPort(ds), reportedAt: ds.dataAsOf };
  },
};

let draining = false;
const drain = new AbortController();

async function consumerLoop(i: number): Promise<void> {
  // XREADGROUP BLOCK 会占住连接，每个消费循环一条独立连接
  const conn = redis.duplicate();
  const q = new RunQueue(conn);
  const consumer = `${owner}#${i}`;
  try {
    while (!draining) {
      let msg;
      try {
        msg = await q.next(consumer, 2000);
      } catch (err) {
        if (draining) break;
        log("读队列失败", { err: String(err) });
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (!msg) continue;
      await runs.markEnqueued(msg.runId).catch(() => undefined);
      const outcome = await executeRun(deps, msg.runId, { ...(msg.traceparent ? { traceparent: msg.traceparent } : {}), drain: drain.signal }).catch((err: unknown) => {
        log("执行 run 失败", { runId: msg.runId, err: String(err) });
        return "RETRY" as const;
      });
      await q.ack(msg.id);
      // 舆情触发的 run 失败了：放掉抢占，下一次触发可以重建
      if (outcome === "FAILED") {
        const r = await runs.get(msg.runId).catch(() => undefined);
        await releaseIncidentClaim(redis, msg.runId, r?.input.incidentKey).catch(() => undefined);
      }
      if (outcome === "DRAINED" || outcome === "RETRY") {
        await queue.enqueue(msg.runId, msg.traceparent);
        await runs.markEnqueued(msg.runId);
      }
    }
  } finally {
    conn.disconnect();
  }
}

// reaper：每 10 秒扫描"租约过期且未结束"和"排队太久"的 run 重新入队；清理崩溃消费者的待确认消息和过期数据集
async function reap(): Promise<void> {
  for (const o of await runs.listOrphans()) {
    await queue.enqueue(o.runId, o.traceparent ?? undefined);
    await runs.markEnqueued(o.runId);
    log("reaper 重新入队", { runId: o.runId });
  }
  await queue.dropStalePending(5 * 60_000);
}
const reaper = setInterval(() => void reap().catch((err) => log("reaper 出错", { err: String(err) })), 10_000);
const cleaner = setInterval(() => void fakeStore.cleanup(24).catch(() => undefined), 3600_000);

const health = createServer((req, res) => {
  const ready = !draining;
  if (req.url === "/healthz/live") return void res.writeHead(200).end("ok");
  if (req.url === "/healthz/ready") return void res.writeHead(ready ? 200 : 503).end(ready ? "ready" : "draining");
  res.writeHead(404).end();
});
health.listen(Number(env["WORKER_HEALTH_PORT"] ?? 3001));

const loops = Array.from({ length: concurrency }, (_, i) => runContext.run({ worker: owner }, () => consumerLoop(i)));
// 舆情突发 → RCA 的触发事件（plan-phase2.md M15）：单独一条阻塞读连接
const triggerConn = redis.duplicate();
const triggerLoop =
  env["OPINION_RCA_TRIGGER"] === "off"
    ? Promise.resolve()
    : incidentTriggerLoop({ redis, conn: triggerConn, runs, queue, pool, owner, log: (m, e) => log(m, e), stopped: () => draining }).catch((err: unknown) => log("舆情触发循环退出", { err: String(err) }));
// 活动信号告警 → 风控研判（plan-phase2.md M16）：RISK_AUTO_TRIGGER=off 时只能在风控台手动发起
const riskLoop =
  env["RISK_AUTO_TRIGGER"] === "off" || !riskPorts
    ? Promise.resolve()
    : riskTriggerLoop({ redis, runs, queue, log: (m, e) => log(m, e), stopped: () => draining }).catch((err: unknown) => log("研判触发循环退出", { err: String(err) }));
log("worker 已启动", { owner, concurrency, model: models.name, realBase: adapter?.baseUrl ?? null, knowledge: knowledge?.mode ?? "off", rcaKnowledgeTool: Boolean(knowledge) && env["KB_RCA_TOOL"] !== "off" });

async function shutdown(signal: string): Promise<void> {
  if (draining) return;
  draining = true;
  log("收到退出信号，开始优雅退出", { signal });
  clearInterval(reaper);
  clearInterval(cleaner);
  if (kbRefresh) clearInterval(kbRefresh);
  drain.abort(new Error(signal));
  await Promise.race([Promise.allSettled([...loops, triggerLoop, riskLoop]), new Promise((r) => setTimeout(r, 20_000))]);
  triggerConn.disconnect();
  health.close();
  await telemetry.shutdown().catch(() => undefined);
  redis.disconnect();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
