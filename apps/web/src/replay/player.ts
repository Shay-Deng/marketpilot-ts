import type { Evidence, RunEvent } from "@marketpilot/contracts";
import type { ApprovalRow, CommandResult } from "../api";
import awardStuck from "./data/award-stuck.json";
import expectedRule from "./data/expected-rule.json";
import notAssembled from "./data/not-assembled.json";

// 排查回放：服务器平时关机，静态页播放在真实底座上录下来的排查（事件、证据、审批都是库里导出的原始记录，不改内容）

export interface Recording {
  runId: string;
  ticketText: string;
  reportedAt: string;
  createdAt: string;
  events: RunEvent[];
  evidence: Evidence[];
  approvals: ApprovalRow[];
}

export interface ReplayCase {
  id: string;
  title: string;
  hint: string;
  // 注入故障时对数据做过的处理，要在页面上说清楚
  note: string;
  rec: Recording;
}

export const CASES: ReplayCase[] = [
  {
    id: "award-stuck",
    title: "奖品一直没到账",
    hint: "查到 S7 发奖任务卡住，报告后可以批准补发",
    note: "故障是主动注入的：给发奖队列下发限流策略，让新消息被拒收。为了满足「超过 5 分钟没到账」，注入时把目标用户的抽奖时间往前挪了约 10 分钟，所以个别记录的时间会差 10 分钟。补发当时由验收脚本批准，并故意重复提交了一次，第二次返回「已完成过」。",
    rec: awardStuck as unknown as Recording,
  },
  {
    id: "not-assembled",
    title: "只抽得到保底奖品",
    hint: "查到活动没装配就开放了抽奖",
    note: "故障是主动注入的：活动没有装配（库存没有写进 Redis）就开放抽奖。",
    rec: notAssembled as unknown as Recording,
  },
  {
    id: "expected-rule",
    title: "怀疑自己被针对",
    hint: "其实不是故障，是活动规则",
    note: "这一次没有注入故障：用户的抽奖次数还没达到解锁门槛，按规则走了兜底奖品。",
    rec: expectedRule as unknown as Recording,
  },
];

export const recordingOf = (runId: string): Recording | undefined => CASES.find((c) => c.rec.runId === runId)?.rec;

// 每条事件相对第一条的延迟：按录制时的真实间隔播放
export function delaysOf(events: RunEvent[]): number[] {
  const t0 = Date.parse(events[0]?.at ?? "");
  return events.map((e) => Math.max(0, Date.parse(e.at) - t0));
}

let instant = false;
// 「直接看结果」：下一次播放不等间隔
export const setInstant = (v: boolean): void => {
  instant = v;
};

export function play(rec: Recording, onEvent: (e: RunEvent) => void): () => void {
  const delays = delaysOf(rec.events);
  const timers = rec.events.map((e, i) => setTimeout(() => onEvent(e), instant ? 0 : delays[i]));
  return () => timers.forEach(clearTimeout);
}

export function commandResult(row: ApprovalRow): CommandResult {
  return {
    status: row.status as CommandResult["status"],
    message: row.message ?? "",
    idempotencyKey: row.idempotencyKey,
    ...(row.ticketId ? { ticketId: row.ticketId } : {}),
  };
}
