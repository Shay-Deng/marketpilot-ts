import { type ActivitySignal, type AwardWindowStats, BUCKET_MS, evaluateActivitySignals, windowPlan } from "@marketpilot/operators";
import type { Redis } from "ioredis";
import { keys, parseBucket } from "./aggregator.js";
import type { ProfileCache } from "./profiles.js";

// 检测任务（design §实时行为流水线 5、§研判与处置 3）：开场 10 分钟每 10 秒算一次，之后每分钟算一次；
// 窗口结束后等 3 秒再算。多个消费者实例里只有拿到 Redis 锁的那个算。
// 结果写 mp:act:{活动}:signals（最近一次）；触发的信号按 (活动, 信号, 奖品, 窗口) 去重后推进 mp:alerts，交给风控研判（M16）

export const ALERTS_KEY = "mp:alerts";
export const signalsKey = (activityId: string) => `mp:act:{${activityId}}:signals`;
const LOCK_KEY = "mp:stream:detector-lock";
// 只看最近一小时有抽奖的活动
const ACTIVE_WINDOW_MS = 3_600_000;

export interface SignalSnapshot {
  activityId: string;
  window: { from: string; to: string; sizeMs: number };
  evaluatedAt: string;
  totals: { draws: number; riskDraws: number; costFen: number };
  signals: ActivitySignal[];
}

export async function readWindow(redis: Redis, activityId: string, from: number, to: number): Promise<AwardWindowStats[]> {
  const p = redis.pipeline();
  for (let b = from; b < to; b += BUCKET_MS) p.hgetall(keys.bucket(activityId, b));
  const res = (await p.exec()) ?? [];
  const sum = new Map<number, AwardWindowStats>();
  for (const [err, h] of res) {
    if (err) throw err;
    for (const [awardId, s] of parseBucket(h as Record<string, string>)) {
      const cur = sum.get(awardId) ?? { awardId, draws: 0, costFen: 0, riskDraws: 0 };
      cur.draws += s.draws;
      cur.costFen += s.costFen;
      cur.riskDraws += s.riskDraws;
      sum.set(awardId, cur);
    }
  }
  return [...sum.values()].sort((a, b) => a.awardId - b.awardId);
}

export async function evaluateActivity(redis: Redis, profiles: ProfileCache, activityId: string, nowMs: number): Promise<SignalSnapshot | null> {
  const profile = await profiles.get(activityId);
  if (!profile) return null;
  const plan = windowPlan(Date.parse(profile.beginAt), nowMs);
  if (!plan) return null;
  const window = await readWindow(redis, activityId, plan.from, plan.to);
  const wins = await redis.hgetall(keys.riskWins(activityId));
  const signals = evaluateActivitySignals({
    window,
    highValueAwards: new Set(profile.awards.filter((a) => a.highValue).map((a) => a.awardId)),
    stock: new Map(profile.awards.filter((a) => a.highValue).map((a) => [a.awardId, a.totalStock])),
    cumulativeRiskWins: new Map(Object.entries(wins).map(([k, v]) => [Number(k), Number(v)])),
  });
  return {
    activityId,
    window: { from: new Date(plan.from).toISOString(), to: new Date(plan.to).toISOString(), sizeMs: plan.sizeMs },
    evaluatedAt: new Date(nowMs).toISOString(),
    totals: window.reduce((t, w) => ({ draws: t.draws + w.draws, riskDraws: t.riskDraws + w.riskDraws, costFen: t.costFen + w.costFen }), { draws: 0, riskDraws: 0, costFen: 0 }),
    signals,
  };
}

// 一轮检测；返回这轮新推出的告警数。没拿到锁返回 null
export async function detectOnce(redis: Redis, profiles: ProfileCache, owner: string, nowMs: number): Promise<number | null> {
  const got = await redis.set(LOCK_KEY, owner, "PX", 9_000, "NX");
  if (got !== "OK" && (await redis.get(LOCK_KEY)) !== owner) return null;
  const active = await redis.zrangebyscore(keys.activities(), nowMs - ACTIVE_WINDOW_MS, "+inf");
  let pushed = 0;
  for (const activityId of active) {
    const snap = await evaluateActivity(redis, profiles, activityId, nowMs);
    if (!snap) continue;
    await redis.set(signalsKey(activityId), JSON.stringify(snap), "EX", 7 * 86_400);
    for (const s of snap.signals.filter((x) => x.triggered)) {
      // 信号 ② 是从开场累计的，越过阈值后每个窗口都成立：同一个奖品一天只报一次；其余按窗口去重
      const scope = s.code === "RISK_STOCK_TAKE" ? snap.window.to.slice(0, 10) : snap.window.to;
      const dedupe = `mp:alert-dedupe:{${activityId}}:${s.code}:${s.awardId ?? "-"}:${scope}`;
      if ((await redis.set(dedupe, "1", "EX", 86_400, "NX")) !== "OK") continue;
      await redis.lpush(ALERTS_KEY, JSON.stringify({ activityId, window: snap.window, signal: s, at: snap.evaluatedAt }));
      await redis.ltrim(ALERTS_KEY, 0, 499);
      pushed++;
    }
  }
  return pushed;
}
