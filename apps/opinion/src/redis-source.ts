import { TEXT_GROUP, TEXT_STREAM } from "@marketpilot/opinion";
import type { Redis } from "ioredis";
import type { TextSource } from "./consumer.js";

// Redis Stream 的消费组读写：新消息用 >；超过 60 秒没确认的（消费者崩了）用 XAUTOCLAIM 接过来
export async function ensureGroup(r: Redis, stream: string, group: string): Promise<void> {
  try {
    await r.xgroup("CREATE", stream, group, "0", "MKSTREAM");
  } catch (err) {
    if (!String(err).includes("BUSYGROUP")) throw err;
  }
}

type Entries = [string, string[]][];
const toMsgs = (entries: Entries) => entries.map(([id, fields]) => ({ id, data: fields[fields.indexOf("data") + 1] ?? "" }));

export class RedisTextSource implements TextSource {
  private readonly r: Redis;
  private readonly consumer: string;
  private lastClaim = 0;
  constructor(r: Redis, consumer: string) {
    this.r = r;
    this.consumer = consumer;
  }
  async read(count: number) {
    if (Date.now() - this.lastClaim > 30_000) {
      this.lastClaim = Date.now();
      const claimed = (await this.r.xautoclaim(TEXT_STREAM, TEXT_GROUP, this.consumer, 60_000, "0-0", "COUNT", count)) as [string, Entries, string[]];
      if (claimed[1]?.length) return toMsgs(claimed[1]);
    }
    const res = (await this.r.xreadgroup("GROUP", TEXT_GROUP, this.consumer, "COUNT", count, "BLOCK", 2000, "STREAMS", TEXT_STREAM, ">")) as [string, Entries][] | null;
    return res?.[0] ? toMsgs(res[0][1]) : [];
  }
  async ack(ids: string[]) {
    if (ids.length) await this.r.xack(TEXT_STREAM, TEXT_GROUP, ...ids);
  }
}
