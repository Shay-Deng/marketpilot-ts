import type { Redis } from "ioredis";

// run 队列（plan.md §3 #14）：Redis Stream 消费组派发；Postgres 的租约是唯一事实来源。
// 消息只是"去看看这个 run"的提示：重复投递无害（抢不到租约就跳过），丢了由 reaper 从数据库补投

export const RUN_STREAM = "mp:runs";
export const RUN_GROUP = "workers";

export interface QueueMessage {
  id: string;
  runId: string;
  traceparent: string | undefined;
}

export class RunQueue {
  private readonly redis: Redis;
  constructor(redis: Redis) {
    this.redis = redis;
  }

  async ensureGroup(): Promise<void> {
    try {
      await this.redis.xgroup("CREATE", RUN_STREAM, RUN_GROUP, "0", "MKSTREAM");
    } catch (err) {
      // 组已存在
      if (!String(err).includes("BUSYGROUP")) throw err;
    }
  }

  async enqueue(runId: string, traceparent?: string): Promise<string> {
    const fields = ["runId", runId, ...(traceparent ? ["traceparent", traceparent] : [])];
    // 流长度大致封顶，避免无限增长
    return (await this.redis.xadd(RUN_STREAM, "MAXLEN", "~", "10000", "*", ...fields)) as string;
  }

  // 阻塞读一条；超时返回 null
  async next(consumer: string, blockMs: number): Promise<QueueMessage | null> {
    const res = (await this.redis.xreadgroup("GROUP", RUN_GROUP, consumer, "COUNT", 1, "BLOCK", blockMs, "STREAMS", RUN_STREAM, ">")) as
      | [string, [string, string[]][]][]
      | null;
    const entry = res?.[0]?.[1]?.[0];
    if (!entry) return null;
    const [id, kv] = entry;
    const m = new Map<string, string>();
    for (let i = 0; i + 1 < kv.length; i += 2) m.set(kv[i]!, kv[i + 1]!);
    return { id, runId: m.get("runId") ?? "", traceparent: m.get("traceparent") };
  }

  async ack(id: string): Promise<void> {
    await this.redis.xack(RUN_STREAM, RUN_GROUP, id);
    await this.redis.xdel(RUN_STREAM, id);
  }

  // 清理崩溃消费者遗留的待确认消息：对应的 run 由 reaper 从数据库重新入队，这里直接确认掉
  async dropStalePending(minIdleMs: number): Promise<number> {
    const res = (await this.redis.xautoclaim(RUN_STREAM, RUN_GROUP, "reaper", minIdleMs, "0", "COUNT", 100)) as [string, [string, string[]][]];
    const ids = (res?.[1] ?? []).map((e) => e[0]);
    if (ids.length) {
      await this.redis.xack(RUN_STREAM, RUN_GROUP, ...ids);
      await this.redis.xdel(RUN_STREAM, ...ids);
    }
    return ids.length;
  }
}
