import type { AgentAdapterClient } from "@marketpilot/adapter-big-market";
import { z } from "zod";

// 活动画像（agent-adapter /agent/v1/stream/activity-profile）：开始时间、各奖品总库存、成本区间、是否高价值。
// 每个活动缓存 60 秒；拿不到时成本按 0、没有高价值奖品，流水线照常计数
export const ActivityProfile = z.object({
  activityId: z.string(),
  strategyId: z.string(),
  beginAt: z.iso.datetime(),
  endAt: z.iso.datetime(),
  state: z.string(),
  awards: z.array(
    z.object({
      awardId: z.number().int(),
      title: z.string(),
      totalStock: z.number().int().nonnegative(),
      rate: z.number(),
      costMinFen: z.number().int().nonnegative(),
      costMaxFen: z.number().int().nonnegative(),
      highValue: z.boolean(),
    }),
  ),
});
export type ActivityProfile = z.infer<typeof ActivityProfile>;

const TTL_MS = 60_000;

export class ProfileCache {
  private readonly cache = new Map<string, { at: number; p: ActivityProfile | null }>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly client: AgentAdapterClient | null;
  private readonly now: () => number;

  constructor(client: AgentAdapterClient | null, now: () => number = Date.now) {
    this.client = client;
    this.now = now;
  }

  // 同步取：没有缓存或过期时在后台刷新，这一次先用旧值（消费热路径不能等 HTTP）
  peek(activityId: string): ActivityProfile | null {
    const c = this.cache.get(activityId);
    if (!c || this.now() - c.at > TTL_MS) void this.refresh(activityId);
    return c?.p ?? null;
  }

  async get(activityId: string): Promise<ActivityProfile | null> {
    const c = this.cache.get(activityId);
    if (!c || this.now() - c.at > TTL_MS) await this.refresh(activityId);
    return this.cache.get(activityId)?.p ?? null;
  }

  // 把没缓存（或过期）的活动画像取回来；取不到也不报错（成本按 0）
  async prepare(activityIds: ReadonlySet<string>): Promise<void> {
    await Promise.all([...activityIds].map((a) => this.get(a)));
  }

  // 一次发放的成本：成本区间取中点（随机积分这类奖品按期望算），按分取整
  costOf(activityId: string, awardId: number): number {
    const a = this.peek(activityId)?.awards.find((x) => x.awardId === awardId);
    return a ? Math.round((a.costMinFen + a.costMaxFen) / 2) : 0;
  }

  private refresh(activityId: string): Promise<void> {
    const running = this.inflight.get(activityId);
    if (running) return running;
    const p = (async () => {
      let profile: ActivityProfile | null = null;
      try {
        if (this.client) profile = ActivityProfile.parse(await this.client.request("GET", `/agent/v1/stream/activity-profile/${encodeURIComponent(activityId)}`));
      } catch {
        // 保留旧值；下次再试
        profile = this.cache.get(activityId)?.p ?? null;
      }
      this.cache.set(activityId, { at: this.now(), p: profile });
    })().finally(() => this.inflight.delete(activityId));
    this.inflight.set(activityId, p);
    return p;
  }
}
