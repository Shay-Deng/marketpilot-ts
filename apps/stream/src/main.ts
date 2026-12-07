import { createServer } from "node:http";
import { hostname } from "node:os";
import { AgentAdapterClient, BigMarketRiskSignalPort } from "@marketpilot/adapter-big-market";
import { Redis } from "ioredis";
import { SimpleConsumer } from "rocketmq-client-nodejs";
import { StreamConsumer } from "./consumer.js";
import { detectOnce } from "./detector.js";
import { ProfileCache } from "./profiles.js";
import { RiskList } from "./risk-list.js";
import { applyOps } from "./sink.js";

// 实时指标流水线消费者（plan-phase2.md M13；design §实时行为流水线：高并发设计）
// RocketMQ topic raffle-behavior ← Canal（只订阅中奖记录表）；消费组 activity-stream；SimpleConsumer 批量拉取
const env = process.env;
const owner = `${hostname()}-${process.pid}`;
const log = {
  info: (msg: string, extra?: Record<string, unknown>) => console.log(JSON.stringify({ level: "info", msg, ...extra, at: new Date().toISOString() })),
  warn: (msg: string, extra?: Record<string, unknown>) => console.warn(JSON.stringify({ level: "warn", msg, ...extra, at: new Date().toISOString() })),
};

const redis = new Redis(env["REDIS_URL"] ?? "redis://127.0.0.1:6379", { maxRetriesPerRequest: 3 });
const adapter = AgentAdapterClient.fromEnv(env);
const profiles = new ProfileCache(adapter);
const riskList = adapter ? new RiskList(new BigMarketRiskSignalPort(adapter)) : null;

const mq = new SimpleConsumer({
  namespace: env["ROCKETMQ_NAMESPACE"] ?? "",
  endpoints: env["ROCKETMQ_ENDPOINTS"] ?? "127.0.0.1:8081",
  consumerGroup: env["ROCKETMQ_GROUP"] ?? "activity-stream",
  subscriptions: new Map([[env["ROCKETMQ_TOPIC"] ?? "raffle-behavior", "*"]]),
  // 长轮询时长：proxy 要求不少于 5 秒（grpcClientConsumerMinLongPollingTimeoutMillis）；有消息会立刻返回，
  // 空轮询返回时消费循环会把累加结果刷掉，所以低流量下一次抽奖最晚约 6 秒进 Redis
  awaitDuration: Number(env["STREAM_AWAIT_MS"] ?? 5_000),
  sslEnabled: env["ROCKETMQ_SSL"] === "true",
});

const consumer = new StreamConsumer({
  source: { receive: (n, invisibleMs) => mq.receive(n, invisibleMs), ack: (m) => mq.ack(m) },
  write: (ops) => applyOps(redis, ops),
  deps: { isRisk: (u) => riskList?.isRisk(u) ?? false, costOf: (a, award) => profiles.costOf(a, award), prepare: (ids) => profiles.prepare(ids) },
  options: { baseOffset: env["BASE_TZ_OFFSET"] ?? "+08:00", batchSize: Number(env["STREAM_BATCH"] ?? 500) },
  log,
});

let detectorErrors = 0;
let alertsPushed = 0;

// 风险名单定时增量同步（默认 60 秒）；启动时先同步一次再开始消费
async function syncRisk(): Promise<void> {
  if (!riskList) return;
  try {
    const n = await riskList.sync();
    if (n > 0) log.info("风险名单已同步", { applied: n, size: riskList.size, seq: riskList.seq });
  } catch (err) {
    log.warn("风险名单同步失败，沿用旧名单", { error: err instanceof Error ? err.message : String(err) });
  }
}

const metrics = () => ({
  owner,
  ...consumer.stats,
  riskList: riskList ? { size: riskList.size, seq: riskList.seq, syncedAt: riskList.lastSyncAt ? new Date(riskList.lastSyncAt).toISOString() : null } : null,
  detector: { alertsPushed, errors: detectorErrors },
});

// 健康检查和指标：/healthz 看最近有没有在刷；/metrics 给 Prometheus 文本，/metrics.json 给脚本
const server = createServer((req, res) => {
  const m = metrics();
  if (req.url === "/healthz") {
    const ok = Date.now() - m.lastFlushAt < 30_000;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ ok, lastFlushAt: new Date(m.lastFlushAt).toISOString() }));
  } else if (req.url === "/metrics.json") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(m));
  } else if (req.url === "/metrics") {
    const lines = [
      `mp_stream_messages_total ${m.messages}`,
      `mp_stream_events_total ${m.events}`,
      `mp_stream_bad_messages_total ${m.badMessages}`,
      `mp_stream_flushes_total ${m.flushes}`,
      `mp_stream_flush_failures_total ${m.flushFailures}`,
      `mp_stream_redis_commands_total ${m.redisCommands}`,
      `mp_stream_acked_total ${m.acked}`,
      `mp_stream_ack_failures_total ${m.ackFailures}`,
      `mp_stream_lag_ms ${m.lagMs}`,
      `mp_stream_degraded ${m.degraded ? 1 : 0}`,
      `mp_stream_risk_list_size ${m.riskList?.size ?? 0}`,
    ];
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end(lines.join("\n") + "\n");
  } else res.writeHead(404).end();
});

async function main(): Promise<void> {
  await syncRisk();
  await mq.startup();
  log.info("流水线消费者已启动", { owner, riskList: riskList?.size ?? null });
  server.listen(Number(env["STREAM_PORT"] ?? 3002), "0.0.0.0");
  // 设计是 60 秒；演示环境调短（docker-compose.stream.yml 里 5 秒），行为剧本先标后抽时流水线能及时认出风险账号
  const riskTimer = setInterval(() => void syncRisk(), Number(env["STREAM_RISK_SYNC_MS"] ?? 60_000));
  const detectorTimer =
    env["STREAM_DETECTOR"] === "false"
      ? null
      : setInterval(() => {
          detectOnce(redis, profiles, owner, Date.now())
            .then((n) => {
              if (n) {
                alertsPushed += n;
                log.info("活动信号告警", { pushed: n });
              }
            })
            .catch((err: unknown) => {
              detectorErrors++;
              log.warn("检测任务失败", { error: err instanceof Error ? err.message : String(err) });
            });
        }, 10_000);
  const stop = () => {
    log.info("收到退出信号：刷完当前批次再退出");
    consumer.stop();
    clearInterval(riskTimer);
    if (detectorTimer) clearInterval(detectorTimer);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await consumer.run();
  await mq.shutdown().catch(() => undefined);
  server.close();
  redis.disconnect();
  log.info("流水线消费者已退出", metrics());
}

main().catch((err: unknown) => {
  log.warn("流水线消费者启动失败", { error: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
