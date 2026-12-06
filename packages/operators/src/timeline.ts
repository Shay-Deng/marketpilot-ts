import { STAGE_IDS, type StageId } from "@marketpilot/contracts";
import type { ChainSnapshot } from "./snapshot.js";

// 时间线拼接（design.md §排查循环 1）：把 8 个阶段的记录按时间合并成一条线并去重

export interface TimelineEntry {
  stage: StageId;
  at: string;
  kind:
    | "quota_deduction"
    | "raffle_order"
    | "chain_decision"
    | "tree_decision"
    | "stock_deduct"
    | "slot_lock"
    | "award_record"
    | "award_hold"
    | "award_task_created"
    | "award_task_updated"
    | "ledger_entry";
  refId: string;
  orderId: string | null;
  summary: string;
}

const STAGE_ORDER = new Map(STAGE_IDS.map((s, i) => [s, i]));

export function buildTimeline(s: ChainSnapshot): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  const push = (e: TimelineEntry) => out.push(e);

  for (const d of s.quota?.deductions ?? []) {
    push({ stage: "S1", at: d.at, kind: "quota_deduction", refId: d.deductId, orderId: d.orderId, summary: `扣减抽奖次数，当日剩余 ${d.dayRemainingAfter}` });
  }
  for (const o of s.orders ?? []) {
    push({ stage: "S2", at: o.at, kind: "raffle_order", refId: o.orderId, orderId: o.orderId, summary: `抽奖订单 ${o.orderId}（${o.state}）` });
  }
  for (const c of s.chain ?? []) {
    push({
      stage: "S3",
      at: c.at,
      kind: "chain_decision",
      refId: c.orderId,
      orderId: c.orderId,
      summary: c.takeover ? `责任链 ${c.node} 节点接管，发放 ${c.awardId ?? "-"}` : `责任链 ${c.node} 节点放行`,
    });
  }
  for (const d of s.tree ?? []) {
    push({
      stage: "S4",
      at: d.at,
      kind: "tree_decision",
      refId: d.orderId,
      orderId: d.orderId,
      summary:
        d.outcome === "AWARD"
          ? `规则树发放奖品 ${d.awardId}`
          : `规则树走兜底 ${d.awardId}（原因 ${d.fallbackReason ?? "无"}，候选 ${d.candidateAwardId}）`,
    });
  }
  for (const a of s.stock ?? []) {
    if (a.lastDeductAt) {
      push({
        stage: "S5",
        at: a.lastDeductAt,
        kind: "stock_deduct",
        refId: a.awardId,
        orderId: null,
        summary: `奖品 ${a.awardId} 最近一次扣减库存，Redis 剩余 ${a.redisRemaining ?? "无 key"}，数据库剩余 ${a.dbRemaining}`,
      });
    }
    for (const l of a.slotLocks) {
      push({ stage: "S5", at: l.at, kind: "slot_lock", refId: l.slotKey, orderId: l.orderId, summary: `库存位锁 ${l.slotKey}` });
    }
  }
  for (const r of s.awardRecords ?? []) {
    push({ stage: "S6", at: r.at, kind: "award_record", refId: r.orderId, orderId: r.orderId, summary: `中奖记录：奖品 ${r.awardId}（${r.state}）` });
  }
  for (const h of s.holds ?? []) {
    push({ stage: "S6", at: h.createdAt, kind: "award_hold", refId: h.orderId, orderId: h.orderId, summary: `进入待发放复核（${h.status}），计划 ${h.releaseAt} 放行` });
  }
  for (const t of s.tasks ?? []) {
    push({ stage: "S7", at: t.createdAt, kind: "award_task_created", refId: t.taskId, orderId: t.orderId, summary: `创建发奖任务 ${t.taskId}` });
    if (t.updatedAt !== t.createdAt) {
      push({ stage: "S7", at: t.updatedAt, kind: "award_task_updated", refId: t.taskId, orderId: t.orderId, summary: `发奖任务 ${t.taskId} 变为 ${t.state}` });
    }
  }
  for (const l of s.ledger ?? []) {
    // 底座没有逐笔金额时只说到账了，不写一个假的 0（模型会把「入账 0」当成异常）
    const what = l.amount === undefined ? `已到账（奖品 ${l.awardId}，底座不逐笔记录金额）` : `入账 ${l.amount}（奖品 ${l.awardId}）`;
    push({ stage: "S8", at: l.at, kind: "ledger_entry", refId: l.ledgerId, orderId: l.orderId, summary: what });
  }

  // 去重：同一阶段、同一类型、同一条记录只保留一次
  const seen = new Set<string>();
  const unique = out.filter((e) => {
    const key = `${e.stage}|${e.kind}|${e.refId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // 按时间排序，同一时刻按阶段顺序
  return unique.sort((a, b) => a.at.localeCompare(b.at) || STAGE_ORDER.get(a.stage)! - STAGE_ORDER.get(b.stage)!);
}
