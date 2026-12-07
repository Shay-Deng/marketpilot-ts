import { parseArgs } from "node:util";
import { Producer } from "rocketmq-client-nodejs";

// 消费端直灌压测（plan-phase2.md M13 验收）：绕过 Canal，直接往 raffle-behavior 投 Canal 格式的扁平消息，
// 测消费者的吞吐、lag 收敛时间和 Redis 写入次数。只用压测专用的活动号（默认 990001，底座里没有这个活动），不碰真实数据。
// 在 stream 容器里跑（和 RocketMQ proxy 在同一个网络）：
//   docker exec marketpilot-stream-1 node --import tsx apps/stream/src/tools/loadgen.ts --messages 100000 --rows 1
const { values } = parseArgs({
  options: {
    messages: { type: "string", default: "10000" },
    rows: { type: "string", default: "1" },
    // 每秒最多发多少条消息，0 表示尽快发
    rate: { type: "string", default: "0" },
    concurrency: { type: "string", default: "256" },
    activity: { type: "string", default: "990001" },
    tag: { type: "string", default: Date.now().toString(36) },
  },
});
const N = Number(values.messages);
const ROWS = Number(values.rows);
const RATE = Number(values.rate);
const CONC = Number(values.concurrency);
const activity = values.activity;
const tag = values.tag;
if (!/^99\d{4}$/.test(activity)) throw new Error("压测只能用 99xxxx 活动号，避免和真实活动混在一起");

const pad = (n: number) => String(n).padStart(2, "0");
// 底座本地时间（+08:00）的 DATETIME 字符串
function baseTime(ms: number): string {
  const d = new Date(ms + 8 * 3_600_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function message(i: number): Buffer {
  const now = Date.now();
  const data = [];
  for (let r = 0; r < ROWS; r++) {
    const k = i * ROWS + r;
    data.push({
      id: String(k),
      user_id: `lt_${tag}_${k % 50_000}`,
      activity_id: activity,
      strategy_id: activity,
      order_id: `${tag}${k}`.slice(-12),
      award_id: String(101 + (k % 8)),
      award_title: "压测",
      award_time: baseTime(now),
      award_state: "create",
    });
  }
  return Buffer.from(JSON.stringify({ database: "big_market_01", table: "user_award_record_000", type: "INSERT", isDdl: false, es: now, ts: now, data }));
}

const producer = new Producer({ endpoints: process.env["ROCKETMQ_ENDPOINTS"] ?? "127.0.0.1:8081", namespace: "", topic: "raffle-behavior" });
await producer.startup();
const started = Date.now();
let next = 0;
let sent = 0;
let failed = 0;
async function worker(): Promise<void> {
  for (;;) {
    const i = next++;
    if (i >= N) return;
    if (RATE > 0) {
      const due = started + (i / RATE) * 1000;
      const wait = due - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    try {
      await producer.send({ topic: "raffle-behavior", tag: "loadtest", keys: [`${tag}-${i}`], body: message(i) });
      sent++;
    } catch {
      failed++;
    }
  }
}
await Promise.all(Array.from({ length: CONC }, () => worker()));
const ms = Date.now() - started;
await producer.shutdown();
console.log(JSON.stringify({ activity, tag, messages: sent, failed, events: sent * ROWS, durationMs: ms, messagesPerSec: Math.round((sent * 1000) / ms), finishedAt: new Date().toISOString() }));
process.exit(0);
