import type { OpinionLabel } from "@marketpilot/contracts";
import { MINUTE, minuteOf, OPINION_TTL_S, opKeys } from "@marketpilot/opinion";
import type { BurstDecision, BurstState, OpinionWindow } from "@marketpilot/operators";
import type { Redis } from "ioredis";

// 计数和检测状态的存取（design §计数：完全不用模型）。Redis 实现跑线上，内存实现跑单测

export interface CountItem {
  activityId: string;
  label: OpinionLabel;
  userId: string;
  atMs: number;
  // 第一次见到这条文本：只有它加文本条数；去重人数用 HyperLogLog，重投也不会多算
  fresh: boolean;
  level: string;
}

export interface DetectorState {
  burst: BurstState;
  // 最后一个算过的窗口
  lastMinuteMs: number | null;
}

export interface OpinionStore {
  record(items: CountItem[]): Promise<void>;
  // [fromMinute, toMinute] 每分钟的去重影响人数和参与人数
  series(activityId: string, label: OpinionLabel, fromMinute: number, toMinute: number): Promise<OpinionWindow[]>;
  // 事件期间去重影响人数合计（跨分钟合并 HyperLogLog）
  affectedUnion(activityId: string, label: OpinionLabel, fromMinute: number, toMinute: number): Promise<number>;
  candidates(sinceMs: number): Promise<{ activityId: string; label: OpinionLabel }[]>;
  markOpen(activityId: string, label: OpinionLabel, open: boolean): Promise<void>;
  getState(activityId: string, label: OpinionLabel): Promise<DetectorState | null>;
  setState(activityId: string, label: OpinionLabel, s: DetectorState, last: BurstDecision & { minuteMs: number }): Promise<void>;
}

const member = (a: string, l: OpinionLabel) => `${a}|${l}`;
const parseMember = (m: string) => {
  const i = m.lastIndexOf("|");
  return { activityId: m.slice(0, i), label: m.slice(i + 1) as OpinionLabel };
};
const minutes = (from: number, to: number) => {
  const out: number[] = [];
  for (let m = from; m <= to; m += MINUTE) out.push(m);
  return out;
};

export class RedisOpinionStore implements OpinionStore {
  private readonly r: Redis;
  constructor(r: Redis) {
    this.r = r;
  }

  async record(items: CountItem[]): Promise<void> {
    if (!items.length) return;
    const p = this.r.pipeline();
    const latest = new Map<string, number>();
    for (const it of items) {
      const m = minuteOf(it.atMs);
      const hk = opKeys.affected(it.activityId, it.label, m);
      p.pfadd(hk, it.userId).expire(hk, OPINION_TTL_S);
      if (it.fresh) {
        const ck = opKeys.counts(it.activityId, m);
        p.hincrby(ck, it.label, 1).expire(ck, OPINION_TTL_S);
      }
      const k = member(it.activityId, it.label);
      latest.set(k, Math.max(latest.get(k) ?? 0, it.atMs));
    }
    for (const [k, at] of latest) p.zadd(opKeys.active(), "GT", at, k);
    const res = await p.exec();
    const err = res?.find(([e]) => e)?.[0];
    if (err) throw err;
  }

  async series(activityId: string, label: OpinionLabel, fromMinute: number, toMinute: number): Promise<OpinionWindow[]> {
    const ms = minutes(fromMinute, toMinute);
    const p = this.r.pipeline();
    for (const m of ms) p.pfcount(opKeys.affected(activityId, label, m)).pfcount(opKeys.participants(activityId, m));
    const res = (await p.exec()) ?? [];
    return ms.map((minuteMs, i) => ({ minuteMs, affected: Number(res[2 * i]?.[1] ?? 0), participants: Number(res[2 * i + 1]?.[1] ?? 0) }));
  }

  async affectedUnion(activityId: string, label: OpinionLabel, fromMinute: number, toMinute: number): Promise<number> {
    // 同一活动的 key 带同一个 hash tag，可以一次 PFCOUNT 多个
    return this.r.pfcount(...minutes(fromMinute, toMinute).map((m) => opKeys.affected(activityId, label, m)));
  }

  async candidates(sinceMs: number): Promise<{ activityId: string; label: OpinionLabel }[]> {
    const [active, open] = await Promise.all([this.r.zrangebyscore(opKeys.active(), sinceMs, "+inf"), this.r.smembers(opKeys.open())]);
    return [...new Set([...active, ...open])].map(parseMember);
  }

  async markOpen(activityId: string, label: OpinionLabel, open: boolean): Promise<void> {
    if (open) await this.r.sadd(opKeys.open(), member(activityId, label));
    else await this.r.srem(opKeys.open(), member(activityId, label));
  }

  async getState(activityId: string, label: OpinionLabel): Promise<DetectorState | null> {
    const s = await this.r.get(opKeys.state(activityId, label));
    return s ? (JSON.parse(s) as DetectorState) : null;
  }

  async setState(activityId: string, label: OpinionLabel, s: DetectorState, last: BurstDecision & { minuteMs: number }): Promise<void> {
    await this.r
      .multi()
      .set(opKeys.state(activityId, label), JSON.stringify(s), "EX", OPINION_TTL_S)
      .set(opKeys.last(activityId, label), JSON.stringify(last), "EX", OPINION_TTL_S)
      .exec();
  }
}

// 单测用：HyperLogLog 用 Set 代替（精确计数）
export class MemoryOpinionStore implements OpinionStore {
  readonly users = new Map<string, Set<string>>();
  readonly counts = new Map<string, number>();
  readonly participants = new Map<string, number>();
  readonly active = new Map<string, number>();
  readonly open = new Set<string>();
  readonly states = new Map<string, DetectorState>();
  readonly last = new Map<string, BurstDecision & { minuteMs: number }>();

  async record(items: CountItem[]): Promise<void> {
    for (const it of items) {
      const k = opKeys.affected(it.activityId, it.label, minuteOf(it.atMs));
      if (!this.users.has(k)) this.users.set(k, new Set());
      this.users.get(k)!.add(it.userId);
      if (it.fresh) this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
      const m = member(it.activityId, it.label);
      this.active.set(m, Math.max(this.active.get(m) ?? 0, it.atMs));
    }
  }
  setParticipants(activityId: string, minuteMs: number, n: number) {
    this.participants.set(opKeys.participants(activityId, minuteMs), n);
  }
  async series(activityId: string, label: OpinionLabel, fromMinute: number, toMinute: number): Promise<OpinionWindow[]> {
    return minutes(fromMinute, toMinute).map((minuteMs) => ({
      minuteMs,
      affected: this.users.get(opKeys.affected(activityId, label, minuteMs))?.size ?? 0,
      participants: this.participants.get(opKeys.participants(activityId, minuteMs)) ?? 0,
    }));
  }
  async affectedUnion(activityId: string, label: OpinionLabel, fromMinute: number, toMinute: number): Promise<number> {
    const all = new Set<string>();
    for (const m of minutes(fromMinute, toMinute)) for (const u of this.users.get(opKeys.affected(activityId, label, m)) ?? []) all.add(u);
    return all.size;
  }
  async candidates(sinceMs: number) {
    return [...new Set([...[...this.active].filter(([, at]) => at >= sinceMs).map(([k]) => k), ...this.open])].map(parseMember);
  }
  async markOpen(activityId: string, label: OpinionLabel, open: boolean) {
    if (open) this.open.add(member(activityId, label));
    else this.open.delete(member(activityId, label));
  }
  async getState(activityId: string, label: OpinionLabel) {
    return this.states.get(member(activityId, label)) ?? null;
  }
  async setState(activityId: string, label: OpinionLabel, s: DetectorState, last: BurstDecision & { minuteMs: number }) {
    this.states.set(member(activityId, label), structuredClone(s));
    this.last.set(member(activityId, label), last);
  }
}
