#!/usr/bin/env node
// 实时指标流水线本机压测（plan-phase2.md M13 验收；不做线上压测）。两部分分开报：
//   A. 消费端直灌：先停消费者，往 RocketMQ 预灌 N 条 Canal 格式的消息（压测专用活动号），再启动消费者，
//      测排空速度（吞吐）、积压从最大到 1 秒内的收敛时间、Redis 每秒写入次数。生产速度不影响消费端的数字
//   B. Canal 端到端：消费者在跑，往底座中奖记录表（8 张分表）批量插 K 行压测专用活动的记录，
//      测从开始插入到全部进 Redis 的时间。测完删掉这些行（流水线的 Canal 不投 DELETE）
// 用法：node scripts/stream-loadtest.mjs [直灌条数，默认 200000] [端到端行数，默认 20000]
// 前提：本机生产编排叠加了 docker-compose.stream.yml
import { execFileSync, spawn } from "node:child_process";

const N = Number(process.argv[2] ?? 200_000);
const K = Number(process.argv[3] ?? 20_000);
const MYSQL_PWD = process.env.BASE_MYSQL_ROOT_PASSWORD ?? "123456";
const COMPOSE = ["compose", "--env-file", ".env.prod-local", "-f", "docker-compose.prod.yml", "-f", "docker-compose.base.yml", "-f", "docker-compose.stream.yml"];
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const consumers = () =>
  sh("docker", ["ps", "--filter", "name=marketpilot-stream-", "--filter", "status=running", "--format", "{{.Names}}"])
    .split("\n")
    .filter((n) => /^marketpilot-stream-\d+$/.test(n));
const metricsOf = (name) => {
  try {
    return JSON.parse(sh("docker", ["exec", name, "node", "-e", "fetch('http://127.0.0.1:3002/metrics.json').then(r=>r.text()).then(t=>process.stdout.write(t))"]));
  } catch {
    return null;
  }
};
const SUM_LUA = `local t=0 for _,k in ipairs(redis.call('keys', ARGV[1])) do local h=redis.call('hgetall',k) for i=1,#h,2 do if string.sub(h[i],-2)==':d' then t=t+tonumber(h[i+1]) end end end return t`;
const redisTotal = (activityId) => Number(sh("docker", ["exec", "marketpilot-redis-1", "redis-cli", "EVAL", SUM_LUA, "0", `mp:act:{${activityId}}:b10:*`]).trim());
const redisCmdStats = () => {
  const out = sh("docker", ["exec", "marketpilot-redis-1", "redis-cli", "INFO", "commandstats"]);
  let n = 0;
  for (const m of out.matchAll(/cmdstat_(hincrby|pfadd|expire|zadd):calls=(\d+)/g)) n += Number(m[2]);
  return n;
};
const pad = (n) => String(n).padStart(2, "0");
const baseTime = (ms) => {
  const d = new Date(ms + 8 * 3_600_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
const mysql = (sql) => sh("docker", ["exec", "-i", "-e", `MYSQL_PWD=${MYSQL_PWD}`, "marketpilot-mysql-1", "mysql", "-uroot", "-N", "-B"], { input: sql });
const fmt = (n) => Math.round(n).toLocaleString("en-US");

const report = {};

// ---------- A. 消费端直灌 ----------
{
  const activity = `99${String(Math.floor(Math.random() * 9000) + 1000)}`;
  const names = consumers();
  console.log(`A. 消费端直灌：活动 ${activity}，${fmt(N)} 条消息（每条 1 行），${names.length} 个消费者`);
  sh("docker", [...COMPOSE, "stop", "stream"], { stdio: "ignore" });
  // 用单独的容器发：不和消费者抢 CPU
  const t0 = Date.now();
  const out = sh("docker", [
    "run",
    "--rm",
    "--network",
    "marketpilot_stream",
    "-e",
    "ROCKETMQ_ENDPOINTS=rmq-broker:8081",
    "marketpilot-app:latest",
    "node",
    "--import",
    "tsx",
    "apps/stream/src/tools/loadgen.ts",
    "--messages",
    String(N),
    "--rows",
    "1",
    "--concurrency",
    "512",
    "--activity",
    activity,
  ]);
  const gen = JSON.parse(out.trim().split("\n").pop());
  console.log(`   预灌完成：${fmt(gen.messages)} 条，用时 ${(gen.durationMs / 1000).toFixed(1)} 秒（生产 ${fmt(gen.messagesPerSec)} 条/秒）`);
  const cmd0 = redisCmdStats();
  const s0 = Date.now();
  sh("docker", [...COMPOSE, "start", "stream"], { stdio: "ignore" });
  const samples = [];
  let maxLag = 0;
  let caughtUpAt = 0;
  for (;;) {
    await sleep(1_000);
    const ms = consumers().map(metricsOf).filter(Boolean);
    const lag = Math.max(0, ...ms.map((m) => m.lagMs));
    maxLag = Math.max(maxLag, lag);
    const total = redisTotal(activity);
    samples.push({ t: Date.now() - s0, total, lag });
    if (total >= gen.messages) {
      caughtUpAt = Date.now();
      break;
    }
    if (Date.now() - s0 > 600_000) break;
  }
  const cmds = redisCmdStats() - cmd0;
  // 吞吐按"第一条进 Redis"到"全部进 Redis"算，不含消费者启动时间
  const first = samples.find((s) => s.total > 0);
  const drainS = (caughtUpAt - s0 - (first ? first.t - 1_000 : 0)) / 1000;
  let peak = 0;
  for (let i = 1; i < samples.length; i++) peak = Math.max(peak, (samples[i].total - samples[i - 1].total) / ((samples[i].t - samples[i - 1].t) / 1000));
  report.direct = {
    messages: gen.messages,
    consumers: names.length,
    drainSeconds: Number(drainS.toFixed(1)),
    throughputPerSec: Math.round(gen.messages / drainS),
    peakPerSec: Math.round(peak),
    maxLagSeconds: Number((maxLag / 1000).toFixed(1)),
    redisWritesPerSec: Math.round(cmds / drainS),
    redisWritesPerThousandEvents: Number(((cmds / gen.messages) * 1000).toFixed(2)),
    totalAfterStart: (Date.now() - t0) / 1000,
  };
  console.log(
    `   ${names.length} 个消费者排空 ${fmt(gen.messages)} 条用时 ${drainS.toFixed(1)} 秒：平均 ${fmt(report.direct.throughputPerSec)} 条/秒，峰值 ${fmt(peak)} 条/秒；` +
      `积压最大 ${report.direct.maxLagSeconds} 秒，排空即收敛；Redis 写入 ${fmt(report.direct.redisWritesPerSec)} 次/秒（每千条事件 ${report.direct.redisWritesPerThousandEvents} 次）`,
  );
}

// ---------- B. Canal 端到端 ----------
{
  const activity = `99${String(Math.floor(Math.random() * 9000) + 1000)}`;
  console.log(`B. Canal 端到端：活动 ${activity}，往 8 张中奖记录分表插 ${fmt(K)} 行`);
  await sleep(3_000);
  const cmd0 = redisCmdStats();
  const tag = Date.now().toString(36).slice(-5);
  const now = baseTime(Date.now());
  const tables = [];
  for (const db of ["big_market_01", "big_market_02"]) for (const t of ["000", "001", "002", "003"]) tables.push(`${db}.user_award_record_${t}`);
  // 每条 INSERT 1000 行，轮流写 8 张表；order_id 是 12 位唯一键
  const statements = [];
  for (let i = 0; i < K; i += 1000) {
    const rows = [];
    for (let j = i; j < Math.min(K, i + 1000); j++) {
      rows.push(`('lt_${tag}_${j % 5000}', ${activity}, ${activity}, '${(tag + String(j).padStart(7, "0")).slice(-12)}', ${101 + (j % 8)}, '压测', '${now}', 'completed')`);
    }
    statements.push(`insert into ${tables[(i / 1000) % 8]} (user_id, activity_id, strategy_id, order_id, award_id, award_title, award_time, award_state) values ${rows.join(",")};`);
  }
  const t0 = Date.now();
  // 插入在后台跑：一边插一边看 Redis
  const ins = spawn("docker", ["exec", "-i", "-e", `MYSQL_PWD=${MYSQL_PWD}`, "marketpilot-mysql-1", "mysql", "-uroot"], { stdio: ["pipe", "ignore", "inherit"] });
  ins.stdin.end(statements.join("\n"));
  let insertedAt = 0;
  ins.on("close", () => (insertedAt = Date.now()));
  let doneAt = 0;
  let maxLag = 0;
  for (;;) {
    await sleep(500);
    const ms = consumers().map(metricsOf).filter(Boolean);
    maxLag = Math.max(maxLag, ...ms.map((m) => m.lagMs));
    if (redisTotal(activity) >= K) {
      doneAt = Date.now();
      break;
    }
    if (Date.now() - t0 > 600_000) break;
  }
  while (!insertedAt) await sleep(100);
  const cmds = redisCmdStats() - cmd0;
  const total = (doneAt - t0) / 1000;
  report.canal = {
    rows: K,
    insertSeconds: Number(((insertedAt - t0) / 1000).toFixed(1)),
    endToEndSeconds: Number(total.toFixed(1)),
    throughputPerSec: Math.round(K / total),
    tailSeconds: Number(((doneAt - insertedAt) / 1000).toFixed(1)),
    maxLagSeconds: Number((maxLag / 1000).toFixed(1)),
    redisWritesPerSec: Math.round(cmds / total),
  };
  console.log(
    `   插入 ${fmt(K)} 行用时 ${report.canal.insertSeconds} 秒；全部进 Redis 用时 ${report.canal.endToEndSeconds} 秒（端到端 ${fmt(report.canal.throughputPerSec)} 条/秒），` +
      `插完后 ${report.canal.tailSeconds} 秒追平；消费端看到的积压最大 ${report.canal.maxLagSeconds} 秒；Redis 写入 ${fmt(report.canal.redisWritesPerSec)} 次/秒`,
  );
  // 清理压测行（流水线的 Canal 不投 DELETE；ES 同步会跟着删）
  mysql(tables.map((t) => `delete from ${t} where activity_id = ${activity};`).join("\n"));
  console.log("   压测行已删除");
}

console.log(`\n${JSON.stringify(report)}`);
