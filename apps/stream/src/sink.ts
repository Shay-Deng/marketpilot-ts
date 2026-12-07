import type { Redis } from "ioredis";
import type { RedisOp } from "./aggregator.js";

// 把一批写操作放进一个 pipeline 一次发出；任何一条失败都算整批失败（调用方不确认消息，等重投）
export async function applyOps(redis: Redis, ops: readonly RedisOp[]): Promise<void> {
  if (ops.length === 0) return;
  const p = redis.pipeline();
  for (const o of ops) {
    if (o.op === "hincrby") p.hincrby(o.key, o.field, o.by);
    else if (o.op === "pfadd") p.pfadd(o.key, ...o.members);
    else if (o.op === "expire") p.expire(o.key, o.seconds);
    // 只往大了改：重放旧消息不会把"最近一次事件时间"改小
    else p.zadd(o.key, "GT", o.score, o.member);
  }
  const res = await p.exec();
  if (!res) throw new Error("Redis pipeline 被丢弃");
  const err = res.find(([e]) => e);
  if (err) throw err[0] as Error;
}
