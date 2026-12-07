import { z } from "zod";
import type { ChunkDraft } from "../types.js";

// 活动规则（design.md §知识源与切分）：底座没有规则文档，由代码按配置表生成规则条款。
// 按条款切，一条一段；奖品表整表一段，转成"列名: 值"文本。条款编号按出现顺序给（第 1 条、第 2 条……）

// agent-adapter GET /agent/v1/kb/activity-rules/{activityId}
export const ActivityRulesSource = z.object({
  activityId: z.string(),
  name: z.string(),
  desc: z.string().nullable(),
  beginAt: z.string(),
  endAt: z.string(),
  state: z.string(),
  strategyId: z.string(),
  skus: z.array(z.object({ sku: z.string(), productAmount: z.number(), totalCount: z.number(), dayCount: z.number(), monthCount: z.number() })),
  awards: z.array(
    z.object({
      awardId: z.string(),
      title: z.string(),
      subtitle: z.string().nullable(),
      count: z.number(),
      rate: z.number(),
      tree: z.string().nullable(),
      highValue: z.boolean(),
    }),
  ),
  strategyRules: z.array(z.object({ ruleModel: z.string(), value: z.string().nullable(), members: z.number().optional(), desc: z.string().nullable() })),
  treeNodes: z.array(z.object({ tree: z.string(), ruleKey: z.string(), value: z.string().nullable(), desc: z.string().nullable() })),
  awardNames: z.record(z.string(), z.string().nullable()),
  configUpdatedAt: z.string().nullable(),
});
export type ActivityRulesSource = z.infer<typeof ActivityRulesSource>;

const BJ = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

// 北京时间 yyyy-MM-dd HH:mm
export function bjTime(iso: string): string {
  const p = Object.fromEntries(BJ.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p["year"]}-${p["month"]}-${p["day"]} ${p["hour"]}:${p["minute"]}`;
}

// 0.0003 → 0.03%；0.79 → 79%
export function percent(rate: number): string {
  return `${Number((rate * 100).toFixed(4)).toString()}%`;
}

const STATE: Record<string, string> = { open: "进行中", create: "未开始", close: "已结束", CREATE: "未开始", OPEN: "进行中", CLOSED: "已结束" };

interface Clause {
  key: string;
  title: string;
  body: string;
}

export function activityRuleChunks(src: ActivityRulesSource): ChunkDraft[] {
  const nameOf = (id: string) => src.awards.find((a) => a.awardId === id)?.title ?? src.awardNames[id] ?? `奖品 ${id}`;
  const quoted = (ids: string[]) => ids.map((id) => `「${nameOf(id)}」`).join("");
  const clauses: Clause[] = [];

  // 活动时间
  clauses.push({
    key: "time",
    title: "活动时间",
    body:
      `活动「${src.name}」的开始时间是北京时间 ${bjTime(src.beginAt)}，结束时间是北京时间 ${bjTime(src.endAt)}，当前状态：${STATE[src.state] ?? src.state}。` +
      (src.desc && src.desc !== src.name ? `活动说明：${src.desc}。` : ""),
  });

  // 参与方式
  if (src.skus.length) {
    const lines = src.skus.map((s) => {
      const limits = [s.dayCount !== s.totalCount ? `每日最多 ${s.dayCount} 次` : "", s.monthCount !== s.totalCount ? `每月最多 ${s.monthCount} 次` : ""].filter(Boolean);
      return `用 ${Number(s.productAmount.toFixed(2))} 积分兑换 ${s.totalCount} 次抽奖机会${limits.length ? `（${limits.join("，")}）` : ""}`;
    });
    clauses.push({ key: "entry", title: "参与方式", body: `参与抽奖需要先用积分兑换抽奖次数，每抽一次消耗一次抽奖机会。可选的兑换方式：${lines.join("；")}。` });
  }

  // 奖品与概率：整表一段
  const lockOf = new Map<string, number>();
  for (const n of src.treeNodes) if (n.ruleKey === "rule_lock" && n.value && /^\d+$/.test(n.value)) lockOf.set(n.tree, Number(n.value));
  if (src.awards.length) {
    const rows = src.awards.map((a) => {
      const lock = a.tree ? lockOf.get(a.tree) : undefined;
      return `奖品: ${a.title} | 中奖概率: ${percent(a.rate)} | 奖品数量: ${a.count} | 解锁条件: ${lock ? `累计抽奖满 ${lock} 次` : "无"}${a.highValue ? " | 高价值奖品: 是" : ""}`;
    });
    clauses.push({ key: "prizes", title: "奖品与概率", body: `本活动的奖品、中奖概率和数量如下：\n${rows.join("\n")}` });
  }

  // 解锁规则：按门槛分组
  const byLock = new Map<number, string[]>();
  for (const a of src.awards) {
    const lock = a.tree ? lockOf.get(a.tree) : undefined;
    if (lock) byLock.set(lock, [...(byLock.get(lock) ?? []), a.awardId]);
  }
  if (byLock.size) {
    const parts = [...byLock.entries()].sort((a, b) => a[0] - b[0]).map(([n, ids]) => `${quoted(ids)}需要在本活动累计抽奖满 ${n} 次后才能抽中`);
    clauses.push({
      key: "lock",
      title: "奖品解锁",
      body: `${parts.join("；")}。抽奖次数还没达到解锁门槛时，即使抽到了这些奖品，也会改发兜底奖品。累计抽奖次数达到门槛后自动解锁，不需要额外操作。`,
    });
  }

  // 权重规则：累计抽奖满 N 次后只在指定范围内抽
  const weight = src.strategyRules.find((r) => r.ruleModel === "rule_weight" && r.value);
  if (weight?.value) {
    const parts = weight.value
      .trim()
      .split(/\s+/)
      .map((g) => g.split(":"))
      .filter((p): p is [string, string] => p.length === 2 && /^\d+$/.test(p[0]!))
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([n, ids]) => `累计抽奖满 ${n} 次后，每次抽奖只在${quoted(ids.split(","))}中抽取`);
    if (parts.length)
      clauses.push({ key: "weight", title: "累计抽奖必中范围", body: `${parts.join("；")}。达到多个门槛时按已达到的最高门槛执行。` });
  }

  // 兜底奖品
  const luck = [...new Set(src.treeNodes.filter((n) => n.ruleKey === "rule_luck_award" && n.value).map((n) => n.value!))];
  if (luck.length) {
    const parts = luck.map((v) => {
      const [id, range] = v.split(":");
      const [lo, hi] = (range ?? "").split(",");
      return `「${nameOf(id!)}」${lo && hi ? `，随机发放 ${lo}～${hi} 积分` : ""}`;
    });
    clauses.push({
      key: "fallback",
      title: "兜底奖品",
      body: `兜底奖品是${parts.join("；或")}。以下情况会改发兜底奖品：抽到的奖品还没解锁、抽到的奖品已经发完。兜底奖品会正常发放到账户。`,
    });
  }

  // 库存
  if (src.treeNodes.some((n) => n.ruleKey === "rule_stock")) {
    clauses.push({
      key: "stock",
      title: "奖品数量与售罄",
      body: "每种奖品的数量有限，发完即止。抽中的奖品已经发完时，这次抽奖改发兜底奖品；奖品数量以奖品表为准，不会额外补充。",
    });
  }

  // 高价值奖品复核
  const hv = src.awards.filter((a) => a.highValue).map((a) => a.awardId);
  if (hv.length) {
    clauses.push({
      key: "hold",
      title: "高价值奖品发放复核",
      body: `抽中${quoted(hv)}这类高价值奖品后，奖品先进入发放复核，复核期间显示为发放中；复核通过后自动发放到账户，不需要用户操作。`,
    });
  }

  // 违规账号：只说规则，不列账号
  const black = src.strategyRules.find((r) => r.ruleModel === "rule_blacklist");
  if (black) {
    clauses.push({
      key: "blacklist",
      title: "违规账号",
      body: `被判定为违规的账号参与抽奖时，只能获得${black.value ? `「${nameOf(black.value)}」` : "兜底奖品"}。`,
    });
  }

  return clauses.map((c, i) => ({
    source: "ACTIVITY_RULE",
    anchor: `rule:${src.activityId}:${c.key}`,
    title: `活动 ${src.activityId} 规则 第${i + 1}条 ${c.title}`,
    content: `第${i + 1}条 ${c.title}：${c.body}`,
    visibility: "PUBLIC",
    exactKeys: [],
    activityId: src.activityId,
    meta: { clauseNo: i + 1, clauseKey: c.key, activityName: src.name },
  }));
}
