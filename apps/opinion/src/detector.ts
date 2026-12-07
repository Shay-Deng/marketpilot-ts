import { BURST_LABELS, type IncidentEvent, OPINION_LABEL_NAMES, type OpinionLabel } from "@marketpilot/contracts";
import { incidentKeyOf, MINUTE, minuteOf, type OpinionRepo } from "@marketpilot/opinion";
import { type BurstParams, DEFAULT_BURST_PARAMS, emptyBurstState, evaluateBurstWindow } from "@marketpilot/operators";
import type { OpinionStore } from "./store.js";

// 舆情突发检测任务（design §识别、§不重复触发）：每 5 秒看一次，每个 (活动, 标签) 按分钟窗口算，窗口结束后等宽限再算
//   状态存 Redis，换实例接着算；检测任务靠 Redis 锁只在一个实例上跑（锁在 main 里）
//   OPEN：写 incident；"奖品未到账"再往 mp:incident-events 发一次 RCA 触发（seq 1）
//   DOUBLED：影响人数翻倍，"奖品未到账"再触发一次复查（seq 2，上限 2 次）
//   CLOSE：安静 30 分钟关闭

export type IncidentSink = Pick<OpinionRepo, "representative" | "openIncident" | "touchIncident" | "closeIncident">;

// 以下标签的突发会触发 RCA（design §Agent 间协作：投诉里"未到账"突发）
export const RCA_LABELS: readonly OpinionLabel[] = ["NOT_RECEIVED"];
// 检测任务停了很久再起来时，最多补算这么多分钟
const MAX_CATCHUP = 10;

export interface DetectorDeps {
  store: OpinionStore;
  repo: IncidentSink;
  emit: (ev: IncidentEvent) => Promise<void>;
  alert?: (a: Record<string, unknown>) => Promise<void>;
  params?: BurstParams;
  // 窗口结束后等多久再算：给文本流留到齐的时间
  graceMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class OpinionDetector {
  private readonly d: DetectorDeps;
  private readonly p: BurstParams;
  readonly stats = { ticks: 0, windows: 0, opened: 0, doubled: 0, closed: 0, rcaEvents: 0 };
  constructor(d: DetectorDeps) {
    this.d = d;
    this.p = d.params ?? DEFAULT_BURST_PARAMS;
  }

  async tick(nowMs: number): Promise<void> {
    this.stats.ticks++;
    const grace = this.d.graceMs ?? 5_000;
    const lastClosed = minuteOf(nowMs - grace) - MINUTE;
    const cands = (await this.d.store.candidates(nowMs - (this.p.baselineMinutes + 2) * MINUTE)).filter((c) => BURST_LABELS.includes(c.label));
    for (const c of cands) await this.evaluate(c.activityId, c.label, lastClosed);
  }

  private async evaluate(activityId: string, label: OpinionLabel, lastClosed: number): Promise<void> {
    const saved = (await this.d.store.getState(activityId, label)) ?? { burst: emptyBurstState(), lastMinuteMs: null };
    let start = saved.lastMinuteMs === null ? lastClosed : saved.lastMinuteMs + MINUTE;
    start = Math.max(start, lastClosed - (MAX_CATCHUP - 1) * MINUTE);
    if (start > lastClosed) return;
    const series = await this.d.store.series(activityId, label, start - this.p.baselineMinutes * MINUTE, lastClosed);
    let state = saved.burst;
    for (let w = start; w <= lastClosed; w += MINUTE) {
      const idx = series.findIndex((x) => x.minuteMs === w);
      const r = evaluateBurstWindow({ history: series.slice(0, idx), current: series[idx]!, state, params: this.p });
      this.stats.windows++;
      const open = r.state.open;
      if (r.event === "OPEN" && open) {
        this.stats.opened++;
        const key = incidentKeyOf(activityId, label, open.startMs);
        const total = await this.d.store.affectedUnion(activityId, label, open.startMs, w);
        const rep = await this.d.repo.representative(activityId, label, open.startMs, w + MINUTE);
        await this.d.repo.openIncident({ key, activityId, label, open, decision: r.decision, affectedTotal: total, sampleTextId: rep?.textId ?? null });
        await this.d.store.markOpen(activityId, label, true);
        await this.d.alert?.({ kind: "OPINION_BURST", incidentKey: key, activityId, label, labelName: OPINION_LABEL_NAMES[label], decision: r.decision, startedAt: new Date(open.startMs).toISOString(), at: new Date(open.alertedMs).toISOString() });
        this.d.log?.("舆情突发", { incidentKey: key, activityId, label, reason: r.decision.reason, affected: total });
        if (RCA_LABELS.includes(label) && rep) await this.trigger({ key, seq: 1, activityId, label, total, rep });
      } else if (open && r.decision.burst) {
        const key = incidentKeyOf(activityId, label, open.startMs);
        const total = await this.d.store.affectedUnion(activityId, label, open.startMs, w);
        await this.d.repo.touchIncident(key, open, r.decision, total);
        if (r.event === "DOUBLED") {
          this.stats.doubled++;
          this.d.log?.("舆情突发影响人数翻倍", { incidentKey: key, affected: r.decision.affected });
          const rep = await this.d.repo.representative(activityId, label, w, w + MINUTE);
          if (RCA_LABELS.includes(label) && rep) await this.trigger({ key, seq: 2, activityId, label, total, rep });
        }
      } else if (r.event === "CLOSE" && state.open) {
        this.stats.closed++;
        const key = incidentKeyOf(activityId, label, state.open.startMs);
        await this.d.repo.closeIncident(key);
        await this.d.store.markOpen(activityId, label, false);
        this.d.log?.("舆情突发结束", { incidentKey: key });
      }
      state = r.state;
      await this.d.store.setState(activityId, label, { burst: state, lastMinuteMs: w }, { ...r.decision, minuteMs: w });
    }
  }

  private async trigger(t: { key: string; seq: 1 | 2; activityId: string; label: OpinionLabel; total: number; rep: { userId: string; text: string; at: string; hasDraw: boolean } }) {
    this.stats.rcaEvents++;
    await this.d.emit({
      incidentKey: t.key,
      seq: t.seq,
      activityId: t.activityId,
      label: t.label,
      affected: t.total,
      sampleUserId: t.rep.userId,
      sampleText: t.rep.text.slice(0, 500),
      sampleAt: t.rep.at,
      sampleHasDraw: t.rep.hasDraw,
    });
  }
}
