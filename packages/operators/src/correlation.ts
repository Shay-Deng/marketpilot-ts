import type { ActivityConfigResult, OpsEvent, OpsEventType, StageStatsResult } from "@marketpilot/contracts";

// 多源关联算子（plan.md §3 #6 #10）：产出 L3 / L4 证据的判定依据，全部是代码规则

export interface RuleTreeDefect {
  code: "MISSING_ROOT" | "DANGLING_EDGE" | "STOCK_SUCCESS_TO_FALLBACK" | "LOCK_PASS_TO_FALLBACK";
  from?: string;
  to?: string;
  message: string;
}

// 节点 id 带树前缀（真实底座把几棵树合成一张图：tree_lock_3.rule_lock）时，取出路径经过的树；不带前缀返回空，表示不限定
export function treeScope(path: string[]): string[] {
  return [...new Set(path.filter((n) => n.includes(".")).map((n) => n.slice(0, n.indexOf("."))))];
}

const inScope = (nodeId: string | undefined, scope: string[]) =>
  scope.length === 0 || (nodeId !== undefined && scope.some((t) => nodeId.startsWith(`${t}.`)));

// 规则树静态检查（等同配置校验 V4：库存扣减成功不能连到兜底；次数锁放行后也不能直接连到兜底）
// scope：只检查这几棵树（用户这次抽奖经过的树），别的树上的缺陷和这次断点无关
export function checkRuleTree(tree: ActivityConfigResult["ruleTree"], scope: string[] = []): RuleTreeDefect[] {
  const nodes = new Map(tree.nodes.map((n) => [n.id, n.type]));
  if (!nodes.has(tree.root)) return [{ code: "MISSING_ROOT", message: `根节点 ${tree.root} 不存在` }];

  const defects: RuleTreeDefect[] = [];
  for (const e of tree.edges) {
    if (!inScope(e.from, scope)) continue;
    const fromType = nodes.get(e.from);
    const toType = nodes.get(e.to);
    if (!fromType || !toType) {
      defects.push({ code: "DANGLING_EDGE", from: e.from, to: e.to, message: `连线 ${e.from}→${e.to} 指向不存在的节点` });
      continue;
    }
    // 库存节点 TAKE_OVER 表示库存扣减成功，应发放奖品，不能连到兜底节点
    if (fromType === "RULE_STOCK" && e.when === "TAKE_OVER" && toType === "RULE_LUCK_AWARD") {
      defects.push({
        code: "STOCK_SUCCESS_TO_FALLBACK",
        from: e.from,
        to: e.to,
        message: `库存节点 ${e.from} 扣减成功后连到了兜底节点 ${e.to}`,
      });
    }
    // 次数锁 ALLOW 表示用户已解锁，应去扣库存；直接连到兜底，解锁的用户永远拿不到这个奖品
    if (fromType === "RULE_LOCK" && e.when === "ALLOW" && toType === "RULE_LUCK_AWARD") {
      defects.push({
        code: "LOCK_PASS_TO_FALLBACK",
        from: e.from,
        to: e.to,
        message: `次数锁节点 ${e.from} 放行（已解锁）后直接连到了兜底节点 ${e.to}，没有经过库存节点`,
      });
    }
  }
  return defects;
}

// 同时段同断点聚合：异常用户达到阈值才算多源关联（L3）；只有目标用户自己异常不算
export function isCorrelatedStageAnomaly(stats: StageStatsResult, minUsers: number): boolean {
  return stats.anomalousUsers >= Math.max(minUsers, 2);
}

export interface CorrelatedChange {
  ref: string;
  kind: "ops_event" | "config_change";
  at: string;
  reason: string;
}

// 故障码 → 能直接解释它的运维事件类型
const CAUSE_EVENTS: Record<string, OpsEventType[]> = {
  AWARD_TASK_STUCK: ["CONSUMER_OFFLINE", "DEPLOY"],
  STOCK_MISMATCH: ["REDIS_STOCK_MANUAL_EDIT"],
  STOCK_SLOT_LOCK_ORPHAN: ["REDIS_STOCK_MANUAL_EDIT"],
  STOCK_REDIS_AHEAD: ["REDIS_STOCK_MANUAL_EDIT"],
  TREE_MISWIRED: ["CONFIG_CHANGE"],
};

// 运行时故障（消息、库存）只看断点前这么久内的事件：更早的发布或运维操作已经被后续正常流量证伪，不能当直接原因
const RUNTIME_LOOKBACK_MIN = 60;
// 每个断点最多关联几条变更：取离断点最近的。事件多了（例如反复演练）也不会把报告撑爆、稀释证据
const MAX_CHANGES = 3;
const RUNTIME_FAULTS = new Set(["AWARD_TASK_STUCK", "STOCK_MISMATCH", "STOCK_SLOT_LOCK_ORPHAN", "STOCK_REDIS_AHEAD"]);

// 变更关联（L4）：时间早于断点、类型与故障码相关的运维事件或配置变更；
// 运行时故障限定回看窗口，配置类故障不限（错配可能是很久以前改的）；都只保留离断点最近的 MAX_CHANGES 条
// treeIds：规则树错配时只关联提到这几棵树的变更（treeScope 算出）；为空不限定
export function correlateChanges(
  faultCode: string,
  breakAt: string,
  events: OpsEvent[],
  configChanges: ActivityConfigResult["changes"],
  treeIds: string[] = [],
): CorrelatedChange[] {
  const mentions = (text: string) => treeIds.length === 0 || treeIds.some((t) => new RegExp(`(^|[^A-Za-z0-9_])${t}([^A-Za-z0-9_]|$)`).test(text));
  const all =
    faultCode === "TREE_MISWIRED"
      ? correlateAll(
          faultCode,
          breakAt,
          events.filter((e) => mentions(`${e.target} ${e.detail}`)),
          configChanges.filter((c) => mentions(c.summary)),
        )
      : correlateAll(faultCode, breakAt, events, configChanges);
  const since = RUNTIME_FAULTS.has(faultCode) ? new Date(Date.parse(breakAt) - RUNTIME_LOOKBACK_MIN * 60_000).toISOString() : "";
  return all
    .filter((c) => c.at >= since)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, MAX_CHANGES)
    .sort((a, b) => a.at.localeCompare(b.at));
}

function correlateAll(
  faultCode: string,
  breakAt: string,
  events: OpsEvent[],
  configChanges: ActivityConfigResult["changes"],
): CorrelatedChange[] {
  const before = events.filter((e) => e.at < breakAt).sort((a, b) => a.at.localeCompare(b.at));

  // 未装配：活动开放事件之前没有装配事件
  if (faultCode === "ASSEMBLY_MISSING") {
    return before
      .filter((e) => e.type === "ACTIVITY_OPENED")
      .filter((open) => !before.some((x) => x.type === "ACTIVITY_ASSEMBLED" && x.at <= open.at))
      .map((e) => ({ ref: e.eventId, kind: "ops_event", at: e.at, reason: `活动在 ${e.at} 开放，开放前没有装配记录` }));
  }

  const types = CAUSE_EVENTS[faultCode];
  if (!types) return [];
  const out: CorrelatedChange[] = before
    .filter((e) => types.includes(e.type))
    .map((e) => ({ ref: e.eventId, kind: "ops_event", at: e.at, reason: `${e.type}（${e.target}）发生在断点之前：${e.detail}` }));
  if (faultCode === "TREE_MISWIRED") {
    for (const c of configChanges.filter((c) => c.at < breakAt)) {
      out.push({ ref: c.changeId, kind: "config_change", at: c.at, reason: `配置变更发生在断点之前：${c.summary}` });
    }
  }
  return out;
}
