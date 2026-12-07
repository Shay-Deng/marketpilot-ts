import { MERGE_LABELS, type TriageLabel } from "@marketpilot/contracts";
import { decideTicketBurst, DEFAULT_TICKET_BURST, stepTicketBurst, type TicketBurstDecision, type TicketBurstParams } from "@marketpilot/operators";
import type { IncidentStore } from "./store.js";

// 计数与突发（design.md §工作流③ 计数与突发：完全不用模型）
//   计数：按 (活动, 标签, 分钟桶) 记去重投诉人数（HyperLogLog），一个用户提 10 张工单只算 1 人
//   突发：每分钟看最近 10 分钟滑动窗口；判定在 operators/ticket-burst（纯函数）
//   突发只决定告警和优先级：给 incident 打上突发标记，之后起的排查 run 走高优先级队列

export const MINUTE = 60_000;
export const minuteOf = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;

export interface TicketCounter {
  record(activityId: string, label: TriageLabel, userId: string, atMs: number): Promise<void>;
  // [fromMinute, toMinute] 这些分钟桶合并后的去重人数
  distinct(activityId: string, label: TriageLabel, fromMinuteMs: number, toMinuteMs: number): Promise<number>;
  // sinceMs 之后有工单的 (活动, 标签)，firstMs 是第一次见到它的分钟
  pairs(sinceMs: number): Promise<{ activityId: string; label: TriageLabel; firstMs: number }[]>;
  getState(activityId: string, label: TriageLabel): Promise<{ streak: number; alertedKey: string | null } | null>;
  setState(activityId: string, label: TriageLabel, s: { streak: number; alertedKey: string | null; last: TicketBurstDecision & { minuteMs: number } }): Promise<void>;
}

export interface BurstAlert {
  incidentKey: string;
  activityId: string;
  label: TriageLabel;
  decision: TicketBurstDecision;
}

export interface BurstWatcherDeps {
  counter: TicketCounter;
  store: IncidentStore;
  quietMs?: number;
  params?: TicketBurstParams;
  onAlert?: (a: BurstAlert) => void | Promise<void>;
}

export class BurstWatcher {
  private readonly p: TicketBurstParams;
  private readonly d: BurstWatcherDeps;
  constructor(d: BurstWatcherDeps) {
    this.d = d;
    this.p = d.params ?? DEFAULT_TICKET_BURST;
  }

  // 看上一个已经结束的分钟
  async tick(nowMs: number): Promise<BurstAlert[]> {
    const m = minuteOf(nowMs) - MINUTE;
    const w = this.p.windowMinutes;
    const alerts: BurstAlert[] = [];
    const quietSince = new Date(nowMs - (this.d.quietMs ?? 30 * MINUTE)).toISOString();
    for (const pair of await this.d.counter.pairs(nowMs - (this.p.baselineMinutes + w) * MINUTE)) {
      if (!MERGE_LABELS.includes(pair.label)) continue;
      const { activityId, label } = pair;
      const current = await this.d.counter.distinct(activityId, label, m - (w - 1) * MINUTE, m);
      const covered = Math.floor((m - pair.firstMs) / MINUTE) + 1;
      // 过去 60 分钟里各个 10 分钟窗口；数据不足 60 分钟时基线不用算
      const history: number[] = [];
      if (covered >= this.p.baselineMinutes) {
        for (let e = m - w * MINUTE; e > m - this.p.baselineMinutes * MINUTE; e -= MINUTE) history.push(await this.d.counter.distinct(activityId, label, e - (w - 1) * MINUTE, e));
      }
      const decision = decideTicketBurst({ current, history, coveredMinutes: covered }, this.p);
      const inc = await this.d.store.openIncidentFor(activityId, label, quietSince);
      const saved = (await this.d.counter.getState(activityId, label)) ?? { streak: 0, alertedKey: null };
      // 换了一个 incident，告警状态重新算
      const alerted = !!inc && saved.alertedKey === inc.incidentKey;
      const step = stepTicketBurst({ streak: saved.streak, alerted }, decision.burst, this.p);
      if (step.alert && inc) {
        await this.d.store.markBurst(inc.incidentKey, new Date(nowMs).toISOString(), decision.reason);
        const a = { incidentKey: inc.incidentKey, activityId, label, decision };
        alerts.push(a);
        await this.d.onAlert?.(a);
      }
      await this.d.counter.setState(activityId, label, {
        streak: step.state.streak,
        alertedKey: step.state.alerted && inc ? inc.incidentKey : null,
        last: { ...decision, minuteMs: m },
      });
    }
    return alerts;
  }
}

// 内存版计数（评测和单测用）：用 Set 代替 HyperLogLog，结果是精确值
export class MemoryTicketCounter implements TicketCounter {
  private readonly buckets = new Map<string, Set<string>>();
  private readonly first = new Map<string, { activityId: string; label: TriageLabel; firstMs: number; lastMs: number }>();
  private readonly states = new Map<string, { streak: number; alertedKey: string | null }>();
  readonly last = new Map<string, TicketBurstDecision & { minuteMs: number }>();

  async record(activityId: string, label: TriageLabel, userId: string, atMs: number) {
    const mm = minuteOf(atMs);
    const k = `${activityId}|${label}|${mm}`;
    let s = this.buckets.get(k);
    if (!s) this.buckets.set(k, (s = new Set()));
    s.add(userId);
    const p = `${activityId}|${label}`;
    const f = this.first.get(p);
    if (!f) this.first.set(p, { activityId, label, firstMs: mm, lastMs: atMs });
    else f.lastMs = Math.max(f.lastMs, atMs);
  }
  async distinct(activityId: string, label: TriageLabel, from: number, to: number) {
    const all = new Set<string>();
    for (let x = from; x <= to; x += MINUTE) for (const u of this.buckets.get(`${activityId}|${label}|${x}`) ?? []) all.add(u);
    return all.size;
  }
  async pairs(sinceMs: number) {
    return [...this.first.values()].filter((f) => f.lastMs >= sinceMs).map(({ activityId, label, firstMs }) => ({ activityId, label, firstMs }));
  }
  async getState(activityId: string, label: TriageLabel) {
    return this.states.get(`${activityId}|${label}`) ?? null;
  }
  async setState(activityId: string, label: TriageLabel, s: { streak: number; alertedKey: string | null; last: TicketBurstDecision & { minuteMs: number } }) {
    this.states.set(`${activityId}|${label}`, { streak: s.streak, alertedKey: s.alertedKey });
    this.last.set(`${activityId}|${label}`, s.last);
  }
}
