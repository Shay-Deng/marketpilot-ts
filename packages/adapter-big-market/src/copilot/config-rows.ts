import type { CostRangeFen, DraftTree, StrategyDraft } from "@marketpilot/contracts";
import { RATE_MAX_DECIMALS } from "@marketpilot/contracts";
import { z } from "zod";

// 草案 ↔ 底座配置行（design.md §Agent① 流程 7 提交；plan-phase2.md M10、D1）
// 底座没有"新建活动"接口，命令网关按这里给出的行直接写配置表，再调装配接口。
// 只写数据行，不改表结构（硬约束 1）

// 底座的时间列是 datetime，按上海时间存
const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
// 黑名单为空时底座会解析出错，写一个不会是真实账号的占位
export const EMPTY_BLACKLIST_PLACEHOLDER = "__mp_none__";

const BaseDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
const Decimal = z.string().regex(/^\d+(\.\d+)?$/);
const RuleKey = z.enum(["rule_lock", "rule_stock", "rule_luck_award"]);
type RuleKey = z.infer<typeof RuleKey>;
type NodeType = DraftTree["root"];

export const BaseConfigRows = z.object({
  raffleActivity: z.object({
    activity_id: z.number().int().positive(),
    activity_name: z.string().max(64),
    activity_desc: z.string().max(128),
    begin_date_time: BaseDateTime,
    end_date_time: BaseDateTime,
    strategy_id: z.number().int().positive(),
    state: z.string().max(8),
  }),
  raffleActivityCount: z.array(
    z.object({
      activity_count_id: z.number().int().positive(),
      total_count: z.number().int(),
      day_count: z.number().int(),
      month_count: z.number().int(),
    }),
  ),
  raffleActivitySku: z.array(
    z.object({
      sku: z.number().int().positive(),
      activity_id: z.number().int().positive(),
      activity_count_id: z.number().int().positive(),
      stock_count: z.number().int(),
      stock_count_surplus: z.number().int(),
      // decimal(10,2)，用字符串保持精确
      product_amount: Decimal,
    }),
  ),
  strategy: z.object({
    strategy_id: z.number().int().positive(),
    strategy_desc: z.string().max(128),
    rule_models: z.string().max(256).nullable(),
  }),
  strategyAward: z.array(
    z.object({
      strategy_id: z.number().int().positive(),
      award_id: z.number().int().positive(),
      award_title: z.string().max(128),
      award_subtitle: z.string().max(128).nullable(),
      award_count: z.number().int(),
      award_count_surplus: z.number().int(),
      // decimal(6,4)
      award_rate: Decimal,
      rule_models: z.string().max(256).nullable(),
      sort: z.number().int(),
    }),
  ),
  strategyRule: z.array(
    z.object({
      strategy_id: z.number().int().positive(),
      award_id: z.number().int().nullable(),
      rule_type: z.number().int(),
      rule_model: z.string().max(16),
      rule_value: z.string().max(256),
      rule_desc: z.string().max(128),
    }),
  ),
  ruleTree: z.array(
    z.object({
      tree_id: z.string().max(32),
      tree_name: z.string().max(64),
      tree_desc: z.string().max(128).nullable(),
      tree_node_rule_key: RuleKey,
    }),
  ),
  ruleTreeNode: z.array(
    z.object({
      tree_id: z.string().max(32),
      rule_key: RuleKey,
      rule_desc: z.string().max(64),
      rule_value: z.string().max(128).nullable(),
    }),
  ),
  ruleTreeNodeLine: z.array(
    z.object({
      tree_id: z.string().max(32),
      rule_node_from: RuleKey,
      rule_node_to: RuleKey,
      rule_limit_type: z.literal("EQUAL"),
      rule_limit_value: z.enum(["ALLOW", "TAKE_OVER"]),
    }),
  ),
});
export type BaseConfigRows = z.infer<typeof BaseConfigRows>;

// 新行用到的编号，由命令网关分配
export interface BaseConfigIds {
  activityId: number;
  strategyId: number;
  // 和 draft.skus 一一对应
  skus: Array<{ sku: number; activityCountId: number }>;
}

// ---------- 时间 ----------

export function toBaseDateTime(iso: string): string {
  const d = new Date(Date.parse(iso) + SHANGHAI_OFFSET_MS);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

export function fromBaseDateTime(s: string): string {
  const d = new Date(Date.parse(`${s.replace(" ", "T")}Z`) - SHANGHAI_OFFSET_MS);
  return d.toISOString().replace(".000Z", "Z");
}

// ---------- 规则树 ----------

const RULE_KEY: Record<NodeType, RuleKey> = {
  RULE_LOCK: "rule_lock",
  RULE_STOCK: "rule_stock",
  RULE_LUCK_AWARD: "rule_luck_award",
};
const NODE_TYPE: Record<RuleKey, NodeType> = {
  rule_lock: "RULE_LOCK",
  rule_stock: "RULE_STOCK",
  rule_luck_award: "RULE_LUCK_AWARD",
};
const NODE_DESC: Record<NodeType, string> = {
  RULE_LOCK: "限定用户已完成N次抽奖后解锁",
  RULE_STOCK: "库存扣减规则",
  RULE_LUCK_AWARD: "兜底奖品",
};

// 规则树编号全局唯一，按策略加前缀，避免和别的活动撞车
export function baseTreeId(strategyId: number, treeId: string): string {
  const id = `s${strategyId}_${treeId}`;
  if (id.length > 32) throw new Error(`规则树编号 ${id} 超过底座的 32 个字符`);
  return id;
}

function draftTreeId(strategyId: number, baseId: string): string {
  const prefix = `s${strategyId}_`;
  return baseId.startsWith(prefix) ? baseId.slice(prefix.length) : baseId;
}

function nodeValue(n: DraftTree["nodes"][number]): string | null {
  if (n.key === "RULE_LOCK") return String(n.lockCount ?? 0);
  if (n.key === "RULE_LUCK_AWARD" && n.fallback) {
    const f = n.fallback;
    return f.creditMin !== undefined && f.creditMax !== undefined ? `${f.awardId}:${f.creditMin},${f.creditMax}` : String(f.awardId);
  }
  return null;
}

function parseNode(key: NodeType, value: string | null): DraftTree["nodes"][number] {
  if (key === "RULE_LOCK") return { key, lockCount: Number(value ?? 0) };
  if (key === "RULE_LUCK_AWARD" && value) {
    const [id, range] = value.split(":");
    const fallback: NonNullable<DraftTree["nodes"][number]["fallback"]> = { awardId: Number(id) };
    if (range) {
      const [min, max] = range.split(",");
      fallback.creditMin = Number(min);
      fallback.creditMax = Number(max);
    }
    return { key, fallback };
  }
  return { key };
}

// ---------- 草案 → 配置行 ----------

export function draftToBaseRows(draft: StrategyDraft, ids: BaseConfigIds): BaseConfigRows {
  if (ids.skus.length !== draft.skus.length) throw new Error("sku 编号个数和草案不一致");
  const { activityId, strategyId } = ids;
  const ruleModels: string[] = [];
  const strategyRule: BaseConfigRows["strategyRule"] = [];
  // 顺序和底座种子一致：先黑名单，再权重
  if (draft.blacklist) {
    ruleModels.push("rule_blacklist");
    const users = draft.blacklist.userIds.length > 0 ? draft.blacklist.userIds : [EMPTY_BLACKLIST_PLACEHOLDER];
    strategyRule.push({
      strategy_id: strategyId,
      award_id: null,
      rule_type: 1,
      rule_model: "rule_blacklist",
      rule_value: `${draft.blacklist.awardId}:${users.join(",")}`,
      rule_desc: "黑名单只发兜底奖品",
    });
  }
  if (draft.weightTiers.length > 0) {
    ruleModels.push("rule_weight");
    strategyRule.push({
      strategy_id: strategyId,
      award_id: null,
      rule_type: 1,
      rule_model: "rule_weight",
      rule_value: draft.weightTiers.map((t) => `${t.threshold}:${t.awardIds.join(",")}`).join(" "),
      rule_desc: "累计抽奖次数达到档位时只在指定奖品里抽",
    });
  }

  const rows: BaseConfigRows = {
    raffleActivity: {
      activity_id: activityId,
      activity_name: draft.name,
      activity_desc: draft.description,
      begin_date_time: toBaseDateTime(draft.beginAt),
      end_date_time: toBaseDateTime(draft.endAt),
      strategy_id: strategyId,
      state: "open",
    },
    raffleActivityCount: draft.skus.map((s, i) => ({
      activity_count_id: ids.skus[i]!.activityCountId,
      total_count: s.draws,
      day_count: s.draws,
      month_count: s.draws,
    })),
    raffleActivitySku: draft.skus.map((s, i) => ({
      sku: ids.skus[i]!.sku,
      activity_id: activityId,
      activity_count_id: ids.skus[i]!.activityCountId,
      stock_count: s.stock,
      stock_count_surplus: s.stock,
      product_amount: s.priceCredits.toFixed(2),
    })),
    strategy: {
      strategy_id: strategyId,
      strategy_desc: draft.description,
      rule_models: ruleModels.length > 0 ? ruleModels.join(",") : null,
    },
    strategyAward: draft.awards.map((a, i) => ({
      strategy_id: strategyId,
      award_id: a.awardId,
      award_title: a.title,
      award_subtitle: a.subtitle ?? null,
      award_count: a.stock,
      award_count_surplus: a.stock,
      award_rate: a.rate.toFixed(RATE_MAX_DECIMALS),
      rule_models: baseTreeId(strategyId, a.treeId),
      sort: i + 1,
    })),
    strategyRule,
    ruleTree: draft.trees.map((t) => ({
      tree_id: baseTreeId(strategyId, t.treeId),
      tree_name: t.treeId,
      tree_desc: `${draft.name} 的规则树`.slice(0, 128),
      tree_node_rule_key: RULE_KEY[t.root],
    })),
    ruleTreeNode: draft.trees.flatMap((t) =>
      t.nodes.map((n) => ({
        tree_id: baseTreeId(strategyId, t.treeId),
        rule_key: RULE_KEY[n.key],
        rule_desc: NODE_DESC[n.key],
        rule_value: nodeValue(n),
      })),
    ),
    ruleTreeNodeLine: draft.trees.flatMap((t) =>
      t.edges.map((e) => ({
        tree_id: baseTreeId(strategyId, t.treeId),
        rule_node_from: RULE_KEY[e.from],
        rule_node_to: RULE_KEY[e.to],
        rule_limit_type: "EQUAL" as const,
        rule_limit_value: e.when,
      })),
    ),
  };
  return BaseConfigRows.parse(rows);
}

// ---------- 配置行 → 草案 ----------

// 底座表里没有的信息：成本、是否高价值，由我们自己的表保存（M11）
export interface AwardExtras {
  costFen: CostRangeFen;
  highValue: boolean;
}

export function baseRowsToDraft(rows: BaseConfigRows, extras: ReadonlyMap<number, AwardExtras>): StrategyDraft {
  const strategyId = rows.strategy.strategy_id;
  const missing = rows.strategyAward.filter((a) => !extras.has(a.award_id)).map((a) => a.award_id);
  if (missing.length > 0) throw new Error(`奖品 ${missing.join(",")} 没有成本信息`);

  const countById = new Map(rows.raffleActivityCount.map((c) => [c.activity_count_id, c]));
  const awards = [...rows.strategyAward]
    .sort((a, b) => a.sort - b.sort)
    .map((a) => {
      const x = extras.get(a.award_id)!;
      return {
        awardId: a.award_id,
        title: a.award_title,
        ...(a.award_subtitle !== null ? { subtitle: a.award_subtitle } : {}),
        stock: a.award_count,
        rate: Number(a.award_rate),
        treeId: draftTreeId(strategyId, a.rule_models ?? ""),
        costFen: x.costFen,
        highValue: x.highValue,
      };
    });

  const trees: DraftTree[] = rows.ruleTree.map((t) => ({
    treeId: draftTreeId(strategyId, t.tree_id),
    root: NODE_TYPE[t.tree_node_rule_key],
    nodes: rows.ruleTreeNode
      .filter((n) => n.tree_id === t.tree_id)
      .map((n) => parseNode(NODE_TYPE[n.rule_key], n.rule_value)),
    edges: rows.ruleTreeNodeLine
      .filter((e) => e.tree_id === t.tree_id)
      .map((e) => ({ from: NODE_TYPE[e.rule_node_from], to: NODE_TYPE[e.rule_node_to], when: e.rule_limit_value })),
  }));

  const rule = (model: string) => rows.strategyRule.find((r) => r.rule_model === model);
  const weight = rule("rule_weight");
  const black = rule("rule_blacklist");
  let blacklist: StrategyDraft["blacklist"] = null;
  if (black) {
    const [id, users = ""] = black.rule_value.split(":");
    blacklist = {
      awardId: Number(id),
      userIds: users.split(",").filter((u) => u !== "" && u !== EMPTY_BLACKLIST_PLACEHOLDER),
    };
  }

  return {
    name: rows.raffleActivity.activity_name,
    description: rows.raffleActivity.activity_desc,
    beginAt: fromBaseDateTime(rows.raffleActivity.begin_date_time),
    endAt: fromBaseDateTime(rows.raffleActivity.end_date_time),
    skus: rows.raffleActivitySku.map((s) => ({
      draws: countById.get(s.activity_count_id)?.total_count ?? 0,
      priceCredits: Number(s.product_amount),
      stock: s.stock_count,
    })),
    awards,
    trees,
    weightTiers: weight
      ? weight.rule_value
          .split(" ")
          .filter((p) => p !== "")
          .map((p) => {
            const [threshold, ids = ""] = p.split(":");
            return { threshold: Number(threshold), awardIds: ids.split(",").map(Number) };
          })
      : [],
    blacklist,
  };
}
