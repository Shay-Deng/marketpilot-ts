import { createServer } from "node:http";
import { hostname } from "node:os";
import { endpointsFromEnv, OpenAiCompatibleGateway } from "@marketpilot/harness";
import { kbModelsFromEnv } from "@marketpilot/knowledge";
import { INCIDENT_STREAM, loadOpinionCorpus, OpinionClassifier, OpinionRepo, opKeys, PgSampleStore, seedSamples, TEXT_GROUP, TEXT_STREAM } from "@marketpilot/opinion";
import { migrate } from "@marketpilot/worker";
import { Redis } from "ioredis";
import pg from "pg";
import { TextConsumer } from "./consumer.js";
import { OpinionDetector } from "./detector.js";
import { ensureGroup, RedisTextSource } from "./redis-source.js";
import { RedisOpinionStore } from "./store.js";

// 舆情快路径（plan-phase2.md M15；design §Agent③ 分类 · 计数 · 识别）：文本流消费者 + 突发检测任务
// 模型挂了快路径照样告警：长尾归待人工，规则和近邻的计数、检测不受影响

const env = process.env;
const owner = `${hostname()}-${process.pid}`;
const log = (msg: string, extra?: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

const pool = new pg.Pool({ connectionString: env["DATABASE_URL"], max: 4 });
const redis = new Redis(env["REDIS_URL"] ?? "redis://127.0.0.1:6379", { maxRetriesPerRequest: 3 });
// 阻塞读单独一个连接
const reader = redis.duplicate({ maxRetriesPerRequest: null });

const { mode, embedder } = kbModelsFromEnv(env);
const eps = endpointsFromEnv(env);
const model = eps ? new OpenAiCompatibleGateway({ primary: eps.primary, fallback: eps.fallback }) : null;
const samples = new PgSampleStore(pool);
const repo = new OpinionRepo(pool);
const store = new RedisOpinionStore(redis);
const classifier = new OpinionClassifier({ embedder, samples, model, log });
const consumer = new TextConsumer({ source: new RedisTextSource(reader, owner), classifier, repo, store, batchSize: Number(env["OPINION_BATCH"] ?? 50), log });
const detector = new OpinionDetector({
  store,
  repo,
  emit: async (ev) => {
    await redis.xadd(INCIDENT_STREAM, "MAXLEN", "~", 10_000, "*", "data", JSON.stringify(ev));
  },
  // 和行为流的活动信号进同一个告警队列，留给 M16 研判
  alert: async (a) => {
    await redis.multi().lpush("mp:alerts", JSON.stringify(a)).ltrim("mp:alerts", 0, 499).exec();
  },
  graceMs: Number(env["OPINION_GRACE_MS"] ?? 5_000),
  log,
});
let detectorErrors = 0;
let seeded = 0;

const metrics = () => ({ owner, mode, embedModel: embedder.model, model: eps?.primary.model ?? null, knn: classifier.knn, seeded, consumer: consumer.stats, detector: { ...detector.stats, errors: detectorErrors } });
const server = createServer((req, res) => {
  const m = metrics();
  if (req.url === "/healthz") {
    const ok = Date.now() - m.consumer.lastBatchAt < 30_000;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ok }));
  } else if (req.url === "/metrics.json") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(m));
  else if (req.url === "/metrics") {
    const lines = [
      `mp_opinion_messages_total ${m.consumer.messages}`,
      `mp_opinion_bad_messages_total ${m.consumer.bad}`,
      ...Object.entries(m.consumer.levels).map(([k, v]) => `mp_opinion_texts_total{level="${k}"} ${v}`),
      `mp_opinion_suspicious_total ${m.consumer.suspicious}`,
      `mp_opinion_failures_total ${m.consumer.failures}`,
      `mp_opinion_incidents_opened_total ${m.detector.opened}`,
      `mp_opinion_rca_events_total ${m.detector.rcaEvents}`,
      `mp_opinion_detector_errors_total ${m.detector.errors}`,
    ];
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end(lines.join("\n") + "\n");
  } else res.writeHead(404).end();
});

async function detectTick(): Promise<void> {
  // 只在拿到锁的实例上算
  const got = await redis.set(opKeys.detectorLock(), owner, "PX", 15_000, "NX");
  if (got !== "OK") {
    if ((await redis.get(opKeys.detectorLock())) !== owner) return;
    await redis.pexpire(opKeys.detectorLock(), 15_000);
  }
  await detector.tick(Date.now());
}

async function main(): Promise<void> {
  await migrate(pool);
  await ensureGroup(redis, TEXT_STREAM, TEXT_GROUP);
  try {
    seeded = await seedSamples(samples, embedder, loadOpinionCorpus().seed);
  } catch (err) {
    log("种子样本入库失败：第 2 级先空着，长尾交给模型", { err: String(err) });
  }
  log("舆情快路径已启动", { owner, mode, embedModel: embedder.model, model: eps?.primary.model ?? null, knnMinSim: classifier.knn.minSim, seeded, samples: await samples.count(embedder.model) });
  server.listen(Number(env["OPINION_PORT"] ?? 3003), "0.0.0.0");
  const timer = setInterval(() => {
    detectTick().catch((err: unknown) => {
      detectorErrors++;
      log("突发检测失败", { err: err instanceof Error ? err.message : String(err) });
    });
  }, Number(env["OPINION_DETECT_MS"] ?? 5_000));
  const stop = () => {
    log("收到退出信号：处理完当前批次再退出");
    consumer.stop();
    clearInterval(timer);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await consumer.run();
  server.close();
  reader.disconnect();
  redis.disconnect();
  await pool.end();
  log("舆情快路径已退出", metrics());
}

main().catch((err: unknown) => {
  log("舆情快路径启动失败", { err: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
