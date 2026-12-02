import type { StageId } from "@marketpilot/contracts";
import type { OntologyParams } from "./ontology/schema.js";
import { type ChainSnapshot, ms } from "./snapshot.js";

// 不变量实现（design.md §链路本体；plan.md §3 #5 #7 #8）
// 每条不变量一个纯函数：输入链路快照和本体参数，输出命中列表。
// 命中分两种：fault（故障断点）和 expected（预期的业务结果，如次数锁走兜底、黑名单接管）。

export interface InvariantHit {
  status: "fault" | "expected";
  // expected 时说明命中了哪种预期结果，对应本体 expectedOutcomes[].when
  when?: string;
  // 断点时刻：被打破的那条记录的时间
  at: string;
  orderId: string | null;
  detail: string;
  // 相关记录 id，便于证据链定位
  refs: string[];
  // false：异常确实存在，但投诉用户这次抽奖没受它影响（例如全局库存对账不平，而用户自己扣库存成功了）。
  // 这类命中不能当用户的断点，只作为同时段的其他异常报告出来
  affectsUser?: false;
}

export interface InvariantImpl {
  stage: StageId;
  // 这条不变量支持的预期结果取值
  expectedWhen: readonly string[];
  // 判定需要的数据；任一为 null 就跳过（数据没查到，无法判定）
  requires: readonly (keyof ChainSnapshot)[];
  check(s: ChainSnapshot, p: OntologyParams): InvariantHit[];
}

const MIN = 60_000;

// 快照里本用户涉及的候选奖品（库存类不变量只看这些，别的奖品上的异常是干扰项）
function candidateAwards(s: ChainSnapshot): Map<string, string> {
  // 奖品 id → 最早一次抽到它的时间
  const out = new Map<string, string>();
  for (const d of s.tree ?? []) {
    const prev = out.get(d.candidateAwardId);
    if (prev === undefined || d.at < prev) out.set(d.candidateAwardId, d.at);
  }
  return out;
}

function fault(at: string, orderId: string | null, detail: string, refs: string[]): InvariantHit {
  return { status: "fault", at, orderId, detail, refs };
}

export const INVARIANT_CHECKS: Record<string, InvariantImpl> = {
  "S1.deduct_has_order": {
    stage: "S1",
    expectedWhen: [],
    requires: ["quota", "orders"],
    check(s) {
      const orderIds = new Set(s.orders!.map((o) => o.orderId));
      return s.quota!.deductions
        .filter((d) => d.orderId === null || !orderIds.has(d.orderId))
        .map((d) =>
          fault(d.at, d.orderId, `扣减 ${d.deductId} 扣了次数，但找不到对应的抽奖订单${d.orderId ? ` ${d.orderId}` : ""}`, [
            d.deductId,
          ]),
        );
    },
  },

  "S2.used_order_has_award": {
    stage: "S2",
    expectedWhen: [],
    requires: ["orders", "awardRecords"],
    check(s) {
      const awarded = new Set(s.awardRecords!.map((r) => r.orderId));
      return s.orders!
        .filter((o) => o.state === "USED" && !awarded.has(o.orderId))
        .map((o) => fault(o.at, o.orderId, `订单 ${o.orderId} 已使用，但没有中奖记录`, [o.orderId]));
    },
  },

  "S3.takeover_skips_tree": {
    stage: "S3",
    expectedWhen: ["BLACKLIST", "RISK_LIST"],
    requires: ["chain", "tree"],
    check(s) {
      const treeOrders = new Set(s.tree!.map((d) => d.orderId));
      const hits: InvariantHit[] = [];
      for (const c of s.chain!) {
        if (!c.takeover) continue;
        if (treeOrders.has(c.orderId)) {
          hits.push(fault(c.at, c.orderId, `订单 ${c.orderId} 被 ${c.node} 节点接管，却仍然进入了规则树`, [c.orderId]));
        } else if (c.node === "BLACKLIST" || c.node === "RISK_LIST") {
          hits.push({
            status: "expected",
            when: c.node,
            at: c.at,
            orderId: c.orderId,
            detail: `订单 ${c.orderId} 被责任链 ${c.node} 节点接管，直接发放兜底奖品 ${c.awardId ?? "-"}`,
            refs: [c.orderId],
          });
        }
      }
      return hits;
    },
  },

  "S4.fallback_has_reason": {
    stage: "S4",
    expectedWhen: ["QUOTA_LOCK", "STOCK_EMPTY"],
    requires: ["tree"],
    check(s) {
      const hits: InvariantHit[] = [];
      for (const d of s.tree!) {
        if (d.outcome !== "FALLBACK") continue;
        if (d.fallbackReason === null) {
          hits.push(
            fault(
              d.at,
              d.orderId,
              `订单 ${d.orderId} 走到了兜底奖品 ${d.awardId}，但没有可解释的原因（库存已扣减：${d.stockDeducted ? "是" : "否"}，路径 ${d.path.join("→")}）`,
              [d.orderId],
            ),
          );
        } else {
          hits.push({
            status: "expected",
            when: d.fallbackReason,
            at: d.at,
            orderId: d.orderId,
            detail: `订单 ${d.orderId} 因 ${d.fallbackReason} 走兜底，候选奖品 ${d.candidateAwardId}，发放兜底奖品 ${d.awardId}`,
            refs: [d.orderId],
          });
        }
      }
      return hits;
    },
  },

  "S5.assembled": {
    stage: "S5",
    expectedWhen: [],
    requires: ["stock", "tree"],
    check(s) {
      const candidates = candidateAwards(s);
      if (candidates.size === 0) return [];
      const firstAt = [...candidates.values()].sort()[0]!;
      // 有装配状态就以它为准；没查到时用"Redis 里没有库存 key"判断
      if (s.assembly) {
        if (s.assembly.assembled) return [];
        return [fault(firstAt, null, `活动 ${s.activityId} 未装配就开放了抽奖，Redis 里没有库存`, [s.activityId])];
      }
      return s.stock!
        .filter((a) => candidates.has(a.awardId) && a.redisRemaining === null)
        .map((a) => fault(candidates.get(a.awardId)!, null, `奖品 ${a.awardId} 在 Redis 里没有库存 key，疑似未装配`, [a.awardId]));
    },
  },

  "S5.redis_le_db": {
    stage: "S5",
    expectedWhen: [],
    requires: ["stock", "tree"],
    check(s) {
      const candidates = candidateAwards(s);
      return s.stock!
        .filter((a) => candidates.has(a.awardId) && a.redisRemaining !== null && a.redisRemaining > a.dbRemaining)
        .map((a) =>
          fault(candidates.get(a.awardId)!, null, `奖品 ${a.awardId} 的 Redis 剩余 ${a.redisRemaining} 大于数据库剩余 ${a.dbRemaining}`, [
            a.awardId,
          ]),
        );
    },
  },

  "S5.redis_decrease_eq_deduct_log": {
    stage: "S5",
    expectedWhen: [],
    requires: ["stock", "tree"],
    check(s, p) {
      const candidates = candidateAwards(s);
      const now = ms(s.dataAsOf);
      const hits: InvariantHit[] = [];
      for (const a of s.stock!) {
        if (!candidates.has(a.awardId) || a.redisRemaining === null) continue;
        // 延迟写回窗口之内的差异是正常的，不判
        if (a.lastDeductAt !== null && now - ms(a.lastDeductAt) <= p.writebackWindowSec * 1000) continue;
        const decrease = a.initialStock - a.redisRemaining;
        if (decrease === a.deductLogCount) continue;
        const detail = `奖品 ${a.awardId} 的 Redis 库存减少了 ${decrease}，但抽奖扣减流水只有 ${a.deductLogCount} 条（初始 ${a.initialStock}，Redis 剩余 ${a.redisRemaining}，数据库剩余 ${a.dbRemaining}）`;
        // 对账是按奖品的全局状态做的：只有用户抽中这个奖品、走到了库存节点却没扣成功，才是这个用户的断点
        const affected = s.tree!
          .filter((d) => d.candidateAwardId === a.awardId && !d.stockDeducted && d.fallbackReason !== "QUOTA_LOCK")
          .sort((x, y) => x.at.localeCompare(y.at))[0];
        if (affected) {
          hits.push(fault(affected.at, affected.orderId, detail, [a.awardId, affected.orderId]));
        } else {
          hits.push({ ...fault(candidates.get(a.awardId)!, null, `${detail}；该用户抽中这个奖品时没有因库存扣减失败受影响，与该用户本次抽奖无关`, [a.awardId]), affectsUser: false });
        }
      }
      return hits;
    },
  },

  "S5.slot_lock_has_order": {
    stage: "S5",
    expectedWhen: [],
    requires: ["stock", "tree"],
    check(s) {
      const candidates = candidateAwards(s);
      const hits: InvariantHit[] = [];
      for (const a of s.stock!) {
        if (!candidates.has(a.awardId)) continue;
        for (const l of a.slotLocks) {
          if (l.orderId === null) {
            hits.push(fault(l.at, null, `奖品 ${a.awardId} 的库存位锁 ${l.slotKey} 没有对应的已提交订单（残留锁）`, [l.slotKey]));
          }
        }
      }
      return hits;
    },
  },

  "S6.award_has_task": {
    stage: "S6",
    expectedWhen: ["AWARD_HOLD"],
    requires: ["awardRecords", "tasks"],
    check(s, p) {
      const tasked = new Set(s.tasks!.map((t) => t.orderId));
      const now = ms(s.dataAsOf);
      const hits: InvariantHit[] = [];
      for (const r of s.awardRecords!) {
        if (tasked.has(r.orderId)) continue;
        const hold = (s.holds ?? []).find((h) => h.orderId === r.orderId);
        // 复核驳回：不再发奖，不要求任务
        if (hold?.status === "REJECTED") continue;
        const deadline = hold ? ms(hold.releaseAt) + p.holdReviewGraceMin * MIN : 0;
        if (hold && (hold.status === "PENDING" || hold.status === "REVIEW") && now <= deadline) {
          hits.push({
            status: "expected",
            when: "AWARD_HOLD",
            at: r.at,
            orderId: r.orderId,
            detail: `奖品 ${r.awardId} 在待发放表中，状态 ${hold.status}，计划 ${hold.releaseAt} 前完成复核`,
            refs: [r.orderId],
          });
          continue;
        }
        const why = hold ? `待发放状态 ${hold.status}，已超过复核时限 ${hold.releaseAt}` : "也没有待发放记录";
        hits.push(fault(r.at, r.orderId, `订单 ${r.orderId} 中了奖品 ${r.awardId}，但没有发奖任务，${why}`, [r.orderId]));
      }
      return hits;
    },
  },

  "S7.task_completes_within_T": {
    stage: "S7",
    expectedWhen: [],
    requires: ["tasks"],
    check(s, p) {
      const now = ms(s.dataAsOf);
      return s.tasks!
        .filter((t) => t.state !== "COMPLETED" && now - ms(t.createdAt) > p.awardTaskTimeoutMin * MIN)
        .map((t) => {
          const ageMin = Math.round((now - ms(t.createdAt)) / MIN);
          return fault(
            t.createdAt,
            t.orderId,
            `发奖任务 ${t.taskId} 创建约 ${ageMin} 分钟仍为 ${t.state}（阈值 ${p.awardTaskTimeoutMin} 分钟，重试 ${t.retryCount} 次）`,
            [t.taskId],
          );
        });
    },
  },

  "S8.completed_task_has_ledger": {
    stage: "S8",
    expectedWhen: [],
    requires: ["tasks", "ledger"],
    check(s) {
      const booked = new Set(s.ledger!.map((l) => l.orderId));
      return s.tasks!
        .filter((t) => t.state === "COMPLETED" && !booked.has(t.orderId))
        .map((t) => fault(t.updatedAt, t.orderId, `发奖任务 ${t.taskId} 已完成，但没有入账记录`, [t.taskId]));
    },
  },
};
