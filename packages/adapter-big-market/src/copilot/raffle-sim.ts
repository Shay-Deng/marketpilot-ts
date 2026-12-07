import type { DraftTree, SimulationReport, StrategyDraft } from "@marketpilot/contracts";
import {
  buildArmoryTable,
  createRng,
  drawFromTable,
  type OutcomeCategory,
  simulateCostDistribution,
  tableRates,
  worstCaseCostFen,
} from "@marketpilot/operators";

// 大营销的抽奖语义，用来模拟一份草案上线后的效果（design.md §Agent① 流程 5；plan-phase2.md M10）
// 第一段：按底座的责任链和规则树逐次模拟，得到"每次抽奖落到哪一类结果"的比例
// 第二段：交给 operators 按预计总抽奖次数多项抽样、库存封顶，得到总成本分布
//
// 对照底座：
// - 责任链：黑名单 → 权重 → 默认。权重用"累计抽奖次数正好等于档位"（AnalyticalEqual），命中后直接返回，不走规则树、不扣库存
// - 规则树：从根节点开始，按节点返回的 ALLOW / TAKE_OVER 找第一条连线；没有连线就停；结果是最后一个节点给出的奖品
//   - 次数锁：当天抽奖次数（含这一次）≥ 解锁次数 → ALLOW，否则 TAKE_OVER，都不带奖品
//   - 库存：扣减成功 → TAKE_OVER 带上抽中的奖品；库存不足 → ALLOW，不带奖品
//   - 兜底：TAKE_OVER 带上兜底奖品
// 已知简化：模拟用户都不在黑名单里；次数锁按"所有抽奖都在同一天"算

// 规则树最多走几步，防止配置成环（V4 已拦，这里只做保护）
const MAX_TREE_STEPS = 10;

export interface TreeOutcome {
  // 最终拿到的奖品；规则树配错拿不到奖品时为 null
  finalAwardId: number | null;
  // 是否扣了抽中奖品的库存
  deducted: boolean;
}

// 规则树小解释器
export function runTree(tree: DraftTree, awardId: number, todayCount: number, stockAvailable: boolean): TreeOutcome {
  const nodes = new Map(tree.nodes.map((n) => [n.key, n]));
  let key: DraftTree["root"] | undefined = tree.root;
  let award: number | null = null;
  let deducted = false;
  for (let step = 0; key !== undefined && step < MAX_TREE_STEPS; step++) {
    const node = nodes.get(key);
    if (!node) break;
    let code: "ALLOW" | "TAKE_OVER";
    if (node.key === "RULE_LOCK") {
      code = todayCount >= (node.lockCount ?? 0) ? "ALLOW" : "TAKE_OVER";
      award = null;
    } else if (node.key === "RULE_STOCK") {
      if (stockAvailable) {
        code = "TAKE_OVER";
        award = awardId;
        deducted = true;
      } else {
        code = "ALLOW";
        award = null;
      }
    } else {
      code = "TAKE_OVER";
      award = node.fallback?.awardId ?? null;
    }
    key = tree.edges.find((e) => e.from === node.key && e.when === code)?.to;
  }
  return { finalAwardId: award, deducted };
}

export interface CampaignBehavior {
  participants: number;
  maxDrawsPerUser: number;
  // 每人平均抽几次；不给时按最多次数的一半估（至少 1 次）
  avgDrawsPerUser?: number;
}

export interface SimulateOptions {
  // 第一段逐次模拟的抽奖次数
  simulatedDraws?: number;
  // 第二段重复抽样次数
  replicates?: number;
  seed?: number;
}

export function averageDraws(b: CampaignBehavior): number {
  const avg = b.avgDrawsPerUser ?? b.maxDrawsPerUser / 2;
  return Math.min(b.maxDrawsPerUser, Math.max(1, avg));
}

// 每个用户抽几次：1 + 二项分布，均值等于平均次数，最多不超过上限
function drawsOfUser(b: CampaignBehavior, rng: () => number): number {
  if (b.maxDrawsPerUser <= 1) return 1;
  const p = (averageDraws(b) - 1) / (b.maxDrawsPerUser - 1);
  let k = 1;
  for (let i = 0; i < b.maxDrawsPerUser - 1; i++) if (rng() < p) k++;
  return k;
}

const categoryKey = (c: Omit<OutcomeCategory, "share">) => `${c.finalAwardId}|${c.deductedAwardId}|${c.stockOutAwardId}`;

export interface StageOneResult {
  simulatedDraws: number;
  categories: OutcomeCategory[];
}

// 第一段：逐次模拟
export function simulateOutcomes(draft: StrategyDraft, b: CampaignBehavior, draws: number, rng: () => number): StageOneResult {
  const order = draft.awards.map((a) => a.awardId);
  const main = buildArmoryTable(draft.awards);
  const byId = new Map(draft.awards.map((a) => [a.awardId, a]));
  const trees = new Map(draft.trees.map((t) => [t.treeId, t]));
  const tiers = new Map(
    draft.weightTiers.map((t) => {
      const awards = t.awardIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
      return [t.threshold, { table: buildArmoryTable(awards), order: awards.map((a) => a.awardId) }];
    }),
  );

  const counts = new Map<string, { c: Omit<OutcomeCategory, "share">; n: number }>();
  const add = (c: Omit<OutcomeCategory, "share">) => {
    const k = categoryKey(c);
    const e = counts.get(k);
    if (e) e.n++;
    else counts.set(k, { c, n: 1 });
  };

  let done = 0;
  while (done < draws) {
    const k = drawsOfUser(b, rng);
    for (let i = 1; i <= k; i++) {
      done++;
      // 权重档位：直接返回，不走规则树、不扣库存
      const tier = tiers.get(i);
      if (tier) {
        add({ finalAwardId: drawFromTable(tier.table, tier.order, rng), deductedAwardId: null, stockOutAwardId: null });
        continue;
      }
      const awardId = drawFromTable(main, order, rng);
      const tree = awardId === null ? undefined : trees.get(byId.get(awardId)!.treeId);
      if (awardId === null || !tree) {
        add({ finalAwardId: null, deductedAwardId: null, stockOutAwardId: null });
        continue;
      }
      const ok = runTree(tree, awardId, i, true);
      if (!ok.deducted) {
        add({ finalAwardId: ok.finalAwardId, deductedAwardId: null, stockOutAwardId: null });
        continue;
      }
      // 扣了库存：再算一遍库存不足时的去向，交给第二段按库存封顶
      const out = runTree(tree, awardId, i, false);
      add({ finalAwardId: ok.finalAwardId, deductedAwardId: awardId, stockOutAwardId: out.finalAwardId });
    }
  }
  return {
    simulatedDraws: done,
    categories: [...counts.values()].map(({ c, n }) => ({ ...c, share: n / done })),
  };
}

// 兜底奖品：规则树兜底节点和黑名单发的奖品（和 V3 的口径一致）
function fallbackAwardIds(d: StrategyDraft): Set<number> {
  const ids = new Set<number>();
  for (const t of d.trees) for (const n of t.nodes) if (n.fallback) ids.add(n.fallback.awardId);
  if (d.blacklist) ids.add(d.blacklist.awardId);
  return ids;
}

// 两段合起来，给出审批卡上的模拟结果
export function simulateCampaign(
  draft: StrategyDraft,
  b: CampaignBehavior & { budgetFen: number },
  opts: SimulateOptions = {},
): SimulationReport {
  const seed = opts.seed ?? 20261206;
  const rng = createRng(seed);
  const stage1 = simulateOutcomes(draft, b, opts.simulatedDraws ?? 100_000, rng);
  const totalDraws = Math.max(1, Math.round(b.participants * averageDraws(b)));
  const replicates = opts.replicates ?? 1000;
  const dist = simulateCostDistribution({
    categories: stage1.categories,
    totalDraws,
    stocks: new Map(draft.awards.map((a) => [a.awardId, a.stock])),
    costs: new Map(draft.awards.map((a) => [a.awardId, a.costFen])),
    replicates,
    seed: seed + 1,
  });

  const finalRate = new Map<number, number>();
  for (const c of stage1.categories) {
    if (c.finalAwardId !== null) finalRate.set(c.finalAwardId, (finalRate.get(c.finalAwardId) ?? 0) + c.share);
  }
  const table = tableRates(buildArmoryTable(draft.awards));
  const fallback = fallbackAwardIds(draft);
  const nonFallbackWinRate = [...finalRate].reduce((s, [id, r]) => (fallback.has(id) ? s : s + r), 0);

  return {
    simulatedDraws: stage1.simulatedDraws,
    totalDraws,
    replicates,
    seed,
    awards: draft.awards.map((a) => ({
      awardId: a.awardId,
      configuredRate: a.rate,
      tableRate: table.get(a.awardId) ?? 0,
      finalRate: finalRate.get(a.awardId) ?? 0,
      expectedIssued: dist.issuedMean.get(a.awardId) ?? 0,
      stockOutProbability: dist.stockOutProbability.get(a.awardId) ?? 0,
    })),
    nonFallbackWinRate,
    costFen: {
      expected: dist.expected,
      p50: dist.p50,
      p95: dist.p95,
      max: dist.max,
      worstCase: worstCaseCostFen(draft, b),
    },
    budgetFen: b.budgetFen,
  };
}
