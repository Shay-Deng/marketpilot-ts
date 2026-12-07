import {
  type AwardCatalogEntry,
  type DraftTree,
  RATE_SCALE,
  type StrategyDraft,
  StrategyDraft as StrategyDraftSchema,
  type ValidationIssue,
  type ValidationReport,
  type ValidationRule,
} from "@marketpilot/contracts";
import { buildArmoryTable, O1_THRESHOLD, rateUnits, tableRates } from "./raffle-armory.js";

// 配置 Copilot 的确定性校验 V1–V7（design.md §确定性校验器、§运行中活动的变更分级；plan-phase2.md M10）
// 全部是纯函数：同一份草案、同一个上下文，结果永远一样。S1（语义评审）由模型做，不在这里

export interface DraftValidationContext {
  // 预算，单位：分
  budgetFen: number;
  // 预计参与人数
  participants: number;
  // 每人最多抽几次
  maxDrawsPerUser: number;
  // 底座奖品目录：草案只能从里面选
  catalog: AwardCatalogEntry[];
  // 运行中的活动：当前线上配置。新建活动时不传
  running?: { current: StrategyDraft } | null;
}

// 底座 strategy_rule.rule_value 是 varchar(256)
const RULE_VALUE_MAX = 256;

type Push = (rule: ValidationRule, code: string, severity: "ERROR" | "WARN", path: string, message: string) => void;

export function validateDraft(input: unknown, ctx: DraftValidationContext): ValidationReport {
  const issues: ValidationIssue[] = [];
  const push: Push = (rule, code, severity, path, message) => issues.push({ rule, code, severity, path, message });

  // V1 结构：不合法就不再往下校验（后面的规则都假定字段齐全）
  const parsed = StrategyDraftSchema.safeParse(input);
  if (!parsed.success) {
    for (const e of parsed.error.issues) push("V1", "SCHEMA", "ERROR", formatPath(e.path), `字段不合法：${e.message}`);
    return report(issues);
  }
  const draft = parsed.data;
  checkUnique(draft, push);
  if (issues.length > 0) return report(issues);

  checkRates(draft, push);
  checkBudget(draft, ctx, push);
  draft.trees.forEach((t, i) => checkTree(t, i, push));
  checkReferences(draft, ctx, push);
  checkAssembly(draft, push);
  if (ctx.running) checkRunningChange(ctx.running.current, draft, push);
  return report(issues);
}

function report(issues: ValidationIssue[]): ValidationReport {
  return { ok: !issues.some((i) => i.severity === "ERROR"), issues };
}

// ---------- V1 ----------

function checkUnique(d: StrategyDraft, push: Push) {
  const seen = new Set<number>();
  d.awards.forEach((a, i) => {
    if (seen.has(a.awardId)) push("V1", "DUPLICATE_AWARD", "ERROR", `awards[${i}].awardId`, `奖品 ${a.awardId} 出现了不止一次`);
    seen.add(a.awardId);
  });
  const trees = new Set<string>();
  d.trees.forEach((t, i) => {
    if (trees.has(t.treeId)) push("V1", "DUPLICATE_TREE", "ERROR", `trees[${i}].treeId`, `规则树 ${t.treeId} 出现了不止一次`);
    trees.add(t.treeId);
  });
}

// ---------- V2 概率 ----------

const pct = (x: number) => `${Number((x * 100).toFixed(2))}%`;

// 概率换成整数格子（万分之一为 1 格）；不是整数说明精度超了
function exactUnits(rate: number, scale: number): { units: number; exact: boolean } {
  const raw = rate * scale;
  const units = Math.round(raw);
  return { units, exact: Math.abs(raw - units) < 1e-6 };
}

function checkRates(d: StrategyDraft, push: Push) {
  let sum = 0;
  d.awards.forEach((a, i) => {
    const { units, exact } = exactUnits(a.rate, RATE_SCALE);
    if (!exact) push("V2", "RATE_PRECISION", "ERROR", `awards[${i}].rate`, `奖品 ${a.awardId} 的概率 ${a.rate} 超过万分之一的精度（最多 4 位小数）`);
    sum += units;
  });
  if (sum !== RATE_SCALE) {
    push("V2", "RATE_SUM", "ERROR", "awards", `所有奖品概率之和是 ${sum / RATE_SCALE}，必须正好等于 1`);
  }
  // 底座按最小概率的位数定查找表大小，比它更细的概率会被截断，配置概率就不再是真实概率
  const table = buildArmoryTable(d.awards);
  d.awards.forEach((a, i) => {
    if ((table.rateRange * rateUnits(a.rate)) % RATE_SCALE === 0) return;
    push(
      "V2",
      "RATE_TRUNCATED",
      "ERROR",
      `awards[${i}].rate`,
      `最小概率决定查找表只有 ${table.rateRange} 格，奖品 ${a.awardId} 的概率 ${a.rate} 会被截成 ${pct((table.cells.get(a.awardId) ?? 0) / table.rateRange)}；` +
        `所有概率的小数位数不能超过最小概率`,
    );
  });
}

// ---------- V3 预算 ----------

// 兜底奖品：规则树兜底节点和黑名单发的奖品。它们没有库存上限，最坏情况下每次抽奖都可能拿到
function fallbackAwardIds(d: StrategyDraft): Set<number> {
  const ids = new Set<number>();
  for (const t of d.trees) for (const n of t.nodes) if (n.fallback) ids.add(n.fallback.awardId);
  if (d.blacklist) ids.add(d.blacklist.awardId);
  return ids;
}

// 最坏成本（分）：有库存的奖品全部按最高成本发完；权重档位每人最多命中一次、不受库存限制；
// 兜底奖品按每次抽奖都拿到最贵的那个算
export interface WorstCaseBreakdown {
  stockedFen: number;
  weightTierFen: number;
  fallbackFen: number;
  // 兜底按多少次抽奖算（人数 × 每人最多次数）
  draws: number;
  fallbackMaxFen: number;
  totalFen: number;
}

export function worstCaseBreakdown(d: StrategyDraft, ctx: Pick<DraftValidationContext, "participants" | "maxDrawsPerUser">): WorstCaseBreakdown {
  const maxCost = new Map(d.awards.map((a) => [a.awardId, a.costFen.maxFen]));
  const fallback = fallbackAwardIds(d);
  let stockedFen = 0;
  for (const a of d.awards) if (!fallback.has(a.awardId)) stockedFen += a.stock * a.costFen.maxFen;
  let weightTierFen = 0;
  for (const t of d.weightTiers) {
    if (t.threshold > ctx.maxDrawsPerUser) continue;
    weightTierFen += ctx.participants * Math.max(0, ...t.awardIds.map((id) => maxCost.get(id) ?? 0));
  }
  const fallbackMaxFen = Math.max(0, ...[...fallback].map((id) => maxCost.get(id) ?? 0));
  const draws = ctx.participants * ctx.maxDrawsPerUser;
  const fallbackFen = draws * fallbackMaxFen;
  return { stockedFen, weightTierFen, fallbackFen, draws, fallbackMaxFen, totalFen: stockedFen + weightTierFen + fallbackFen };
}

export function worstCaseCostFen(d: StrategyDraft, ctx: Pick<DraftValidationContext, "participants" | "maxDrawsPerUser">): number {
  return worstCaseBreakdown(d, ctx).totalFen;
}

const yuan = (fen: number) => Math.round(fen / 100).toLocaleString("en-US");

function checkBudget(d: StrategyDraft, ctx: DraftValidationContext, push: Push) {
  const b = worstCaseBreakdown(d, ctx);
  if (b.totalFen > ctx.budgetFen) {
    // 报错里给出构成和代码算好的上限，模型照着改，不用自己算
    const room = ctx.budgetFen - b.stockedFen - b.weightTierFen;
    const cap = room > 0 ? Math.floor(room / b.draws) : 0;
    const hint =
      b.fallbackFen > 0 && cap >= 1
        ? `要在预算内：兜底奖品的最高成本（costFen.maxFen，以及规则树兜底节点的积分上限 creditMax）不能超过 ${cap} 分，或者减少有库存奖品的库存`
        : "要在预算内：减少有库存奖品的库存或换成本更低的奖品";
    push(
      "V3",
      "BUDGET_EXCEEDED",
      "ERROR",
      "awards",
      `最坏成本约 ${yuan(b.totalFen)} 元，超过预算 ${yuan(ctx.budgetFen)} 元（有库存奖品发完 ${yuan(b.stockedFen)} 元` +
        `${b.weightTierFen ? `，权重档位 ${yuan(b.weightTierFen)} 元` : ""}，兜底按 ${b.draws.toLocaleString("en-US")} 次抽奖每次 ${b.fallbackMaxFen} 分算 ${yuan(b.fallbackFen)} 元）。${hint}`,
    );
  }
  if (d.weightTiers.length > 0) {
    push(
      "V3",
      "WEIGHT_BYPASSES_STOCK",
      "WARN",
      "weightTiers",
      "权重档位抽中的奖品不经过规则树、不扣库存，最坏情况下会超出库存发放；最坏成本已按每人每档命中一次计入",
    );
  }
}

// ---------- V4 规则树 ----------

function checkTree(t: DraftTree, ti: number, push: Push) {
  const at = `trees[${ti}]`;
  const nodes = new Map<string, DraftTree["nodes"][number]>();
  t.nodes.forEach((n, ni) => {
    if (nodes.has(n.key)) push("V4", "DUPLICATE_NODE", "ERROR", `${at}.nodes[${ni}]`, `规则树 ${t.treeId} 里 ${n.key} 出现了不止一次`);
    else nodes.set(n.key, n);
    if (n.key === "RULE_LOCK" && n.lockCount === undefined) {
      push("V4", "LOCK_COUNT_MISSING", "ERROR", `${at}.nodes[${ni}]`, `规则树 ${t.treeId} 的次数锁没有配置解锁次数`);
    }
    if (n.key === "RULE_LUCK_AWARD" && !n.fallback) {
      push("V4", "FALLBACK_MISSING", "ERROR", `${at}.nodes[${ni}]`, `规则树 ${t.treeId} 的兜底节点没有配置兜底奖品`);
    }
  });
  if (!nodes.has(t.root)) push("V4", "MISSING_ROOT", "ERROR", at, `规则树 ${t.treeId} 的根节点 ${t.root} 不存在`);

  // 合法的连线：from、to 都存在；同一个出口（from + 结果）只取第一条，和底座一致
  const next = new Map<string, string>();
  t.edges.forEach((e, ei) => {
    const p = `${at}.edges[${ei}]`;
    if (!nodes.has(e.from) || !nodes.has(e.to)) {
      push("V4", "DANGLING_EDGE", "ERROR", p, `规则树 ${t.treeId} 的连线 ${e.from}→${e.to} 指向不存在的节点`);
      return;
    }
    const exit = `${e.from}:${e.when}`;
    if (next.has(exit)) {
      push("V4", "DUPLICATE_EDGE", "ERROR", p, `规则树 ${t.treeId} 的 ${e.from} 在 ${e.when} 时有不止一条去向，底座只会走第一条`);
      return;
    }
    next.set(exit, e.to);
    if (e.from === "RULE_LUCK_AWARD") {
      push("V4", "FALLBACK_NOT_TERMINAL", "ERROR", p, `规则树 ${t.treeId} 的兜底节点必须是终点，不能再连到 ${e.to}`);
    }
    if (e.from === "RULE_STOCK" && e.when === "TAKE_OVER") {
      if (e.to === "RULE_LUCK_AWARD") {
        push("V4", "STOCK_SUCCESS_TO_FALLBACK", "ERROR", p, `规则树 ${t.treeId}：库存扣减成功后连到了兜底节点，会扣了库存却发兜底奖`);
      } else {
        push("V4", "STOCK_SUCCESS_NOT_TERMINAL", "ERROR", p, `规则树 ${t.treeId}：库存扣减成功后又连到 ${e.to}，抽中的奖品会被覆盖`);
      }
    }
    if (e.from === "RULE_LOCK" && e.when === "ALLOW" && e.to === "RULE_LUCK_AWARD") {
      push("V4", "LOCK_PASS_TO_FALLBACK", "ERROR", p, `规则树 ${t.treeId}：次数锁放行（已解锁）后直接连到兜底，解锁的用户永远拿不到这个奖品`);
    }
  });

  if (!nodes.has(t.root)) return;

  // 从根出发能走到的节点；每个能走到的节点，没有奖品的结果都必须有去向
  const reachable = new Set<string>([t.root]);
  const queue = [t.root as string];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const when of ["ALLOW", "TAKE_OVER"]) {
      const to = next.get(`${cur}:${when}`);
      if (to && !reachable.has(to)) {
        reachable.add(to);
        queue.push(to);
      }
    }
  }
  for (const key of nodes.keys()) {
    if (!reachable.has(key)) push("V4", "UNREACHABLE_NODE", "WARN", at, `规则树 ${t.treeId} 的 ${key} 从根节点走不到`);
  }
  // 次数锁两种结果都不带奖品；库存节点放行（库存不足）不带奖品
  const needs: Record<string, string[]> = { RULE_LOCK: ["ALLOW", "TAKE_OVER"], RULE_STOCK: ["ALLOW"], RULE_LUCK_AWARD: [] };
  for (const key of reachable) {
    for (const when of needs[key] ?? []) {
      if (!next.has(`${key}:${when}`)) {
        push("V4", "MISSING_BRANCH", "ERROR", at, `规则树 ${t.treeId} 的 ${key} 返回 ${when} 时没有去向，这次抽奖拿不到奖品`);
      }
    }
  }

  // 成环：底座的决策引擎会一直走下去
  const state = new Map<string, "visiting" | "done">();
  const visit = (key: string): boolean => {
    if (state.get(key) === "visiting") return true;
    if (state.get(key) === "done") return false;
    state.set(key, "visiting");
    for (const when of ["ALLOW", "TAKE_OVER"]) {
      const to = next.get(`${key}:${when}`);
      if (to && visit(to)) return true;
    }
    state.set(key, "done");
    return false;
  };
  if ([...nodes.keys()].some((k) => visit(k))) push("V4", "CYCLE", "ERROR", at, `规则树 ${t.treeId} 的连线成环`);
}

// ---------- V5 引用完整性 ----------

function checkReferences(d: StrategyDraft, ctx: DraftValidationContext, push: Push) {
  const catalog = new Map(ctx.catalog.map((c) => [c.awardId, c]));
  const pool = new Set(d.awards.map((a) => a.awardId));
  const treeIds = new Set(d.trees.map((t) => t.treeId));
  const used = new Set<string>();

  d.awards.forEach((a, i) => {
    const c = catalog.get(a.awardId);
    if (!c) push("V5", "AWARD_NOT_IN_CATALOG", "ERROR", `awards[${i}].awardId`, `奖品 ${a.awardId} 不在底座的奖品目录里`);
    else if (!c.deliverable) {
      push("V5", "AWARD_NOT_DELIVERABLE", "WARN", `awards[${i}].awardId`, `奖品 ${a.awardId}（${c.awardKey}）在底座里没有发放实现，抽中了也发不出去`);
    }
    if (!treeIds.has(a.treeId)) push("V5", "TREE_NOT_FOUND", "ERROR", `awards[${i}].treeId`, `奖品 ${a.awardId} 指向的规则树 ${a.treeId} 不存在`);
    used.add(a.treeId);
  });
  d.trees.forEach((t, i) => {
    if (!used.has(t.treeId)) push("V5", "UNUSED_TREE", "WARN", `trees[${i}]`, `规则树 ${t.treeId} 没有奖品使用`);
    t.nodes.forEach((n, ni) => {
      const f = n.fallback;
      if (!f) return;
      const p = `trees[${i}].nodes[${ni}].fallback`;
      if (!pool.has(f.awardId)) {
        push("V5", "FALLBACK_NOT_IN_POOL", "ERROR", p, `兜底奖品 ${f.awardId} 不在本策略的奖品池里，底座发奖时会查不到`);
      }
      const hasMin = f.creditMin !== undefined;
      const hasMax = f.creditMax !== undefined;
      if (hasMin !== hasMax || (hasMin && f.creditMin! > f.creditMax!)) {
        push("V5", "FALLBACK_CREDIT_RANGE", "ERROR", p, "兜底积分范围要同时给出下限和上限，且下限不大于上限");
      } else if (hasMin && catalog.get(f.awardId)?.randomCredit === false) {
        push("V5", "FALLBACK_CREDIT_NOT_APPLICABLE", "WARN", p, `奖品 ${f.awardId} 不是随机积分，积分范围不会生效`);
      }
    });
  });

  if (!d.blacklist) {
    push("V5", "BLACKLIST_MISSING", "WARN", "blacklist", "没有配置黑名单规则，风控审批后的风险名单无法在这个活动生效");
  } else {
    if (!pool.has(d.blacklist.awardId)) {
      push("V5", "BLACKLIST_AWARD_NOT_IN_POOL", "ERROR", "blacklist.awardId", `黑名单奖品 ${d.blacklist.awardId} 不在本策略的奖品池里`);
    }
    // 底座把名单存成"奖品:用户1,用户2"，逗号和冒号会把解析弄乱
    if (d.blacklist.userIds.some((u) => /[,:\s]/.test(u))) {
      push("V5", "BLACKLIST_USER_INVALID", "ERROR", "blacklist.userIds", "黑名单用户 ID 不能包含逗号、冒号或空白");
    }
    if (`${d.blacklist.awardId}:${d.blacklist.userIds.join(",")}`.length > RULE_VALUE_MAX) {
      push("V5", "BLACKLIST_TOO_LONG", "ERROR", "blacklist.userIds", `黑名单写进底座后超过 ${RULE_VALUE_MAX} 个字符，底座存不下`);
    }
  }

  let prev = 0;
  d.weightTiers.forEach((t, i) => {
    const p = `weightTiers[${i}]`;
    for (const id of t.awardIds) {
      if (!pool.has(id)) push("V5", "WEIGHT_AWARD_NOT_IN_POOL", "ERROR", p, `权重档位 ${t.threshold} 里的奖品 ${id} 不在奖品池里`);
    }
    if (t.threshold <= prev) {
      push("V5", "WEIGHT_THRESHOLD_NOT_INCREASING", "ERROR", p, `权重档位的门槛必须严格递增（${prev} 之后是 ${t.threshold}）`);
    }
    prev = Math.max(prev, t.threshold);
    if (t.threshold > ctx.maxDrawsPerUser) {
      push("V5", "WEIGHT_THRESHOLD_UNREACHABLE", "WARN", p, `权重档位门槛 ${t.threshold} 次超过每人最多 ${ctx.maxDrawsPerUser} 次，没人能达到`);
    }
  });
  const weightValue = d.weightTiers.map((t) => `${t.threshold}:${t.awardIds.join(",")}`).join(" ");
  if (weightValue.length > RULE_VALUE_MAX) {
    push("V5", "WEIGHT_RULE_TOO_LONG", "ERROR", "weightTiers", `权重档位写进底座后超过 ${RULE_VALUE_MAX} 个字符，底座存不下`);
  }
}

// ---------- V6 装配可行性 ----------

function checkAssembly(d: StrategyDraft, push: Push) {
  const table = buildArmoryTable(d.awards);
  if (table.algorithm === "OLOGN") {
    push(
      "V6",
      "ALGORITHM_OLOGN",
      "WARN",
      "awards",
      `最小概率决定的范围值是 ${table.rateRange}，超过 ${O1_THRESHOLD}，底座会改用区间表（O(log n)）抽奖；` +
        `区间表有 1/${table.total} 的概率抽不到任何奖品`,
    );
  }
  d.awards.forEach((a, i) => {
    if (table.cells.get(a.awardId) === 0) {
      push("V6", "TABLE_CELL_ZERO", "ERROR", `awards[${i}].rate`, `奖品 ${a.awardId} 在查找表里占 0 格，永远抽不到`);
    }
  });
  // 权重档位单独装配一张表，只含档位里的奖品，按格子数重新归一
  const byId = new Map(d.awards.map((a) => [a.awardId, a]));
  d.weightTiers.forEach((t, i) => {
    const tier = buildArmoryTable(t.awardIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])));
    if (tier.total === 0 || (tier.total === tier.rateRange && tier.miss === 0)) return;
    const r = tableRates(tier);
    const parts = t.awardIds.map((id) => `${id} 实际 ${pct(r.get(id) ?? 0)}`).join("、");
    push("V6", "TIER_RENORMALIZED", "WARN", `weightTiers[${i}]`, `权重档位 ${t.threshold} 次只在这些奖品里按概率比例抽：${parts}`);
  });
}

// ---------- V7 运行中活动 ----------

// 运行中只允许：补库存、延长结束时间、黑名单成员增删；其余策略配置冻结
function checkRunningChange(cur: StrategyDraft, next: StrategyDraft, push: Push) {
  const curAwards = new Map(cur.awards.map((a) => [a.awardId, a]));
  const curIds = [...curAwards.keys()].sort().join(",");
  const nextIds = next.awards.map((a) => a.awardId).sort().join(",");
  if (curIds !== nextIds) push("V7", "FROZEN_CHANGE", "ERROR", "awards", "运行中的活动不能增减或更换奖品");

  next.awards.forEach((a, i) => {
    const c = curAwards.get(a.awardId);
    if (!c) return;
    if (a.rate !== c.rate) push("V7", "FROZEN_CHANGE", "ERROR", `awards[${i}].rate`, `运行中的活动不能改奖品 ${a.awardId} 的概率`);
    if (a.treeId !== c.treeId) push("V7", "FROZEN_CHANGE", "ERROR", `awards[${i}].treeId`, `运行中的活动不能改奖品 ${a.awardId} 的规则树`);
    if (a.stock < c.stock) push("V7", "STOCK_DECREASE", "ERROR", `awards[${i}].stock`, `运行中的活动不能减少奖品 ${a.awardId} 的库存`);
  });
  if (next.beginAt !== cur.beginAt) push("V7", "FROZEN_CHANGE", "ERROR", "beginAt", "运行中的活动不能改开始时间");
  if (next.endAt < cur.endAt) push("V7", "END_EARLIER", "ERROR", "endAt", "运行中的活动只能延长、不能提前结束");
  for (const field of ["trees", "weightTiers", "skus"] as const) {
    for (const p of diffPaths(cur[field], next[field], field)) {
      push("V7", "FROZEN_CHANGE", "ERROR", p, `运行中的活动不能改 ${p}`);
    }
  }
  if ((cur.blacklist?.awardId ?? null) !== (next.blacklist?.awardId ?? null)) {
    push("V7", "FROZEN_CHANGE", "ERROR", "blacklist.awardId", "运行中的活动不能改黑名单发的奖品");
  }
}

// 两个值不同的叶子路径
function diffPaths(a: unknown, b: unknown, path: string): string[] {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return [path];
    return a.flatMap((x, i) => diffPaths(x, b[i], `${path}[${i}]`));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) =>
      diffPaths((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`),
    );
  }
  return a === b ? [] : [path];
}

function formatPath(path: readonly PropertyKey[]): string {
  return path.map((p, i) => (typeof p === "number" ? `[${p}]` : `${i === 0 ? "" : "."}${String(p)}`)).join("");
}
