import { BUCKET_MS, bucketStart } from "@marketpilot/operators";
import type { DrawEvent } from "./flat-message.js";

// 消费者本地预聚合（design §实时行为流水线 3、4）：先在内存里累加，每秒刷一次 Redis。
// 按 (活动, 10 秒桶) 一个 Hash，字段是 "奖品:d"（开出次数）、"奖品:c"（发放成本，分）、"奖品:r"（其中风险账号抽中的次数）；
// 每个活动每分钟一个 HyperLogLog 统计参与人数；风险账号累计抽中各奖品的次数单独一个 Hash（信号 ② 要从开场累计）。
// key 里的 {活动} 是 Redis Cluster 的 hash tag：同一个活动的 key 落在同一个分片，检测任务一次读完

export const TTL_BUCKET_S = 86_400;
export const TTL_MINUTE_S = 7 * 86_400;
export const MINUTE_MS = 60_000;

export const keys = {
  bucket: (activityId: string, bucketMs: number) => `mp:act:{${activityId}}:b10:${bucketMs}`,
  uv: (activityId: string, minuteMs: number) => `mp:act:{${activityId}}:uv:${minuteMs}`,
  riskWins: (activityId: string) => `mp:act:{${activityId}}:riskwins`,
  // 流水线见过的活动（score = 最近一次事件时间），检测任务按它挑要算的活动
  activities: () => "mp:stream:activities",
};

export type RedisOp =
  | { op: "hincrby"; key: string; field: string; by: number }
  | { op: "pfadd"; key: string; members: string[] }
  | { op: "expire"; key: string; seconds: number }
  | { op: "zadd-max"; key: string; member: string; score: number };

interface Cell {
  d: number;
  c: number;
  r: number;
}

export interface AggregatorDeps {
  // 这个用户现在是不是风险账号（本地内存名单，一次 Map 查询）
  isRisk: (userId: string) => boolean;
  // 一次发放的成本（分）；不知道的奖品按 0
  costOf: (activityId: string, awardId: number) => number;
  // 累加一批事件之前调用：把这批里没缓存的活动画像（成本、高价值）先取回来，否则新活动的第一批会按 0 成本算
  prepare?: (activityIds: ReadonlySet<string>) => Promise<void>;
}

export class Aggregator {
  private buckets = new Map<string, Map<number, Cell>>();
  private uv = new Map<string, Set<string>>();
  private riskWins = new Map<string, Map<number, number>>();
  private lastSeen = new Map<string, number>();
  private count = 0;
  private readonly deps: AggregatorDeps;

  constructor(deps: AggregatorDeps) {
    this.deps = deps;
  }

  get size(): number {
    return this.count;
  }

  // degraded：积压超过 2 分钟时只保留计数和风险账号命中，暂停参与人数这类次要统计
  add(e: DrawEvent, degraded = false): void {
    this.count++;
    const risk = this.deps.isRisk(e.userId);
    const b = bucketStart(e.atMs, BUCKET_MS);
    const bk = `${e.activityId}|${b}`;
    let cells = this.buckets.get(bk);
    if (!cells) this.buckets.set(bk, (cells = new Map()));
    let cell = cells.get(e.awardId);
    if (!cell) cells.set(e.awardId, (cell = { d: 0, c: 0, r: 0 }));
    cell.d++;
    cell.c += this.deps.costOf(e.activityId, e.awardId);
    if (risk) {
      cell.r++;
      let w = this.riskWins.get(e.activityId);
      if (!w) this.riskWins.set(e.activityId, (w = new Map()));
      w.set(e.awardId, (w.get(e.awardId) ?? 0) + 1);
    }
    if (!degraded) {
      const uk = `${e.activityId}|${bucketStart(e.atMs, MINUTE_MS)}`;
      let set = this.uv.get(uk);
      if (!set) this.uv.set(uk, (set = new Set()));
      set.add(e.userId);
    }
    this.lastSeen.set(e.activityId, Math.max(this.lastSeen.get(e.activityId) ?? 0, e.atMs));
  }

  // 把累加结果变成一批 Redis 写操作（每个 key 的每个字段一次 HINCRBY，每个活动每分钟一次 PFADD），并清空本地状态
  drain(): RedisOp[] {
    const ops: RedisOp[] = [];
    for (const [bk, cells] of this.buckets) {
      const [activityId, b] = split(bk);
      const key = keys.bucket(activityId, b);
      for (const [awardId, cell] of cells) {
        ops.push({ op: "hincrby", key, field: `${awardId}:d`, by: cell.d });
        if (cell.c !== 0) ops.push({ op: "hincrby", key, field: `${awardId}:c`, by: cell.c });
        if (cell.r !== 0) ops.push({ op: "hincrby", key, field: `${awardId}:r`, by: cell.r });
      }
      ops.push({ op: "expire", key, seconds: TTL_BUCKET_S });
    }
    for (const [uk, users] of this.uv) {
      const [activityId, m] = split(uk);
      const key = keys.uv(activityId, m);
      ops.push({ op: "pfadd", key, members: [...users] });
      ops.push({ op: "expire", key, seconds: TTL_MINUTE_S });
    }
    for (const [activityId, wins] of this.riskWins) {
      const key = keys.riskWins(activityId);
      for (const [awardId, n] of wins) ops.push({ op: "hincrby", key, field: String(awardId), by: n });
    }
    for (const [activityId, at] of this.lastSeen) ops.push({ op: "zadd-max", key: keys.activities(), member: activityId, score: at });
    this.reset();
    return ops;
  }

  // 刷 Redis 失败时丢掉本地累加：对应的消息都没确认，会重投、重新累加
  reset(): void {
    this.buckets = new Map();
    this.uv = new Map();
    this.riskWins = new Map();
    this.lastSeen = new Map();
    this.count = 0;
  }
}

function split(k: string): [string, number] {
  const i = k.lastIndexOf("|");
  return [k.slice(0, i), Number(k.slice(i + 1))];
}

// 读一个桶 Hash 回来：awardId → {draws, costFen, riskDraws}
export function parseBucket(h: Record<string, string>): Map<number, { draws: number; costFen: number; riskDraws: number }> {
  const out = new Map<number, { draws: number; costFen: number; riskDraws: number }>();
  for (const [f, v] of Object.entries(h)) {
    const [a, kind] = f.split(":");
    const awardId = Number(a);
    if (!Number.isInteger(awardId)) continue;
    let s = out.get(awardId);
    if (!s) out.set(awardId, (s = { draws: 0, costFen: 0, riskDraws: 0 }));
    const n = Number(v);
    if (kind === "d") s.draws += n;
    else if (kind === "c") s.costFen += n;
    else if (kind === "r") s.riskDraws += n;
  }
  return out;
}
