import { RATE_SCALE, type StrategyDraft } from "@marketpilot/contracts";

// 兜底概率补齐（plan-phase2.md M11，progress.md M11 偏离）：概率是代码算的量（硬约束 4），
// 模型只给非兜底奖品的概率，兜底奖品 = 1 − 其他之和（按万分之一的整数算，没有浮点误差）。
// 只在"规则树里恰好一个兜底奖品、它在奖池里、其他概率都是 4 位以内小数、其他之和 < 1"时补；否则原样返回，交给校验报错

export interface FallbackFill {
  awardId: number;
  from: number;
  to: number;
}

export function fillFallbackRate(d: StrategyDraft): { draft: StrategyDraft; filled: FallbackFill | null } {
  const ids = new Set<number>();
  for (const t of d.trees) for (const n of t.nodes) if (n.fallback) ids.add(n.fallback.awardId);
  if (ids.size !== 1) return { draft: d, filled: null };
  const fid = [...ids][0]!;
  const fb = d.awards.find((a) => a.awardId === fid);
  if (!fb) return { draft: d, filled: null };
  let others = 0;
  for (const a of d.awards) {
    if (a.awardId === fid) continue;
    const units = Math.round(a.rate * RATE_SCALE);
    if (Math.abs(units - a.rate * RATE_SCALE) > 1e-6) return { draft: d, filled: null };
    others += units;
  }
  const rest = RATE_SCALE - others;
  if (rest <= 0) return { draft: d, filled: null };
  const to = rest / RATE_SCALE;
  if (to === fb.rate) return { draft: d, filled: null };
  return {
    draft: { ...d, awards: d.awards.map((a) => (a.awardId === fid ? { ...a, rate: to } : a)) },
    filled: { awardId: fid, from: fb.rate, to },
  };
}
