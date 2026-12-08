import { createServer } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentAdapterClient,
  BigMarketCommandPort,
  BigMarketCopilotPort,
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
import { createKnowledge } from "./knowledge.js";
import { createModelFactory, ModelLedger } from "./models.js";
import { RUN_STREAM_HIGH, RunQueue } from "./queue.js";
import { initTelemetry } from "./telemetry.js";
import { singletonLoop, TicketService } from "./tickets.js";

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
  priceOf: ledger.cost,
  copilotFor: () => copilotPorts,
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

// 工单分诊与归并（design.md §工作流③）
const tickets = new TicketService({
  pool,
  redis,
  runs,
  queue,
  ontology,
  port: bigMarketPort,
  // 分诊的隔离抽取和 RCA 用同一套模型配置（没配模型时是 Mock）
  modelFor: (key) => models.modelFor(key, "rca"),
  owner,
  log: (m, e) => log(m, e),
});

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
      await q.ack(msg.id, msg.stream);
      // 工单归并的代表 run 结束：结论挂到组上，组员进核对
      if (outcome === "DONE" || outcome === "FAILED" || outcome === "CANCELLED") {
        await tickets.onRunFinished(msg.runId).catch((err: unknown) => log("组结论回写失败", { runId: msg.runId, err: String(err) }));
      }
      if (outcome === "DRAINED" || outcome === "RETRY") {
        await queue.enqueue(msg.runId, msg.traceparent, msg.stream === RUN_STREAM_HIGH ? "high" : "normal");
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
// 分诊循环每个 worker 都跑（SKIP LOCKED 领工单）；核对、突发两个循环全局只跑一份
async function triageLoop(): Promise<void> {
  while (!draining) {
    const n = await tickets.triageBatch(10).catch((err: unknown) => {
      log("分诊循环出错", { err: String(err) });
      return 0;
    });
    if (n === 0) await new Promise((r) => setTimeout(r, 500));
  }
}
const verifyPaced = Number(env["TICKET_VERIFY_PER_SECOND"] ?? 5);
let lastSweep = 0;
const ticketLoops = [
  triageLoop(),
  singletonLoop(
    redis,
    "ticket-verify",
    owner,
    1000,
    async () => {
      if (!tickets.engine) return;
      await tickets.engine.verifierTick(verifyPaced);
      if (Date.now() - lastSweep >= 10_000) {
        lastSweep = Date.now();
        await tickets.sweepFinishedRuns();
        await tickets.engine.closeQuiet();
      }
    },
    () => draining,
    (m, e) => log(m, e),
  ),
  singletonLoop(redis, "ticket-burst", owner, 60_000, async () => void (await tickets.burst.tick(Date.now())), () => draining, (m, e) => log(m, e)),
];
log("worker 已启动", { owner, concurrency, model: models.name, realBase: adapter?.baseUrl ?? null, knowledge: knowledge?.mode ?? "off", rcaKnowledgeTool: Boolean(knowledge) && env["KB_RCA_TOOL"] !== "off" });

async function shutdown(signal: string): Promise<void> {
  if (draining) return;
  draining = true;
  log("收到退出信号，开始优雅退出", { signal });
  clearInterval(reaper);
  clearInterval(cleaner);
  if (kbRefresh) clearInterval(kbRefresh);
  drain.abort(new Error(signal));
  await Promise.race([Promise.allSettled([...loops, ...ticketLoops]), new Promise((r) => setTimeout(r, 20_000))]);
  health.close();
  await telemetry.shutdown().catch(() => undefined);
  redis.disconnect();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
