import {
  type ActivityConfigView,
  AssemblySnapshot,
  AwardCatalogEntry,
  type CommandEnvelope,
  type CommandResult,
  type CopilotConfigPort,
  type MarketingCommandPort,
  NEW_CONFIG_HASH,
  PortError,
  type PreparedCommand,
  type SimulationReport,
  type StrategyDraft,
} from "@marketpilot/contracts";
import { buildArmoryTable } from "@marketpilot/operators";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AgentAdapterClient } from "../client.js";
import { type AwardExtras, baseRowsToDraft, BaseConfigRows, draftToBaseRows, toBaseDateTime } from "./config-rows.js";
import { simulateCampaign } from "./raffle-sim.js";

// Copilot 的配置端口（plan-phase2.md M11）：Agent 只依赖 contracts 里的 CopilotConfigPort。
// BigMarketCopilotPort 走 Java agent-adapter；InMemoryCopilotPort 在内存里模拟同一套行为，给单测和评测用

// 键排序的 JSON：配置行放进命令 payload 前先规范化，同一份草案每次得到同一个字符串（票据哈希、幂等都靠它）
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

const pct = (r: number) => `${Number((r * 100).toFixed(4))}%`;
const yuan = (fen: number) => `${(fen / 100).toFixed(2)} 元`;

// 新建活动：草案 → 配置行 → 平铺 payload；顺带算出 TS 预期的查找表，提交后和底座回读比对
export function prepareSubmitWith(draft: StrategyDraft, next: { activityId: number; strategyId: number; sku: number; activityCountId: number }): PreparedCommand {
  const ids = {
    activityId: next.activityId,
    strategyId: next.strategyId,
    skus: draft.skus.map((_, i) => ({ sku: next.sku + i, activityCountId: next.activityCountId + i })),
  };
  const rows = draftToBaseRows(draft, ids);
  const extras = Object.fromEntries(draft.awards.map((a) => [String(a.awardId), { costFen: a.costFen, highValue: a.highValue }]));
  const table = buildArmoryTable(draft.awards);
  const diff = [
    `新建活动 ${ids.activityId}「${draft.name}」，策略 ${ids.strategyId}`,
    `时间（上海）：${rows.raffleActivity.begin_date_time} ～ ${rows.raffleActivity.end_date_time}`,
    ...draft.skus.map((s, i) => `sku ${ids.skus[i]!.sku}：${s.priceCredits} 积分买 ${s.draws} 次，共 ${s.stock} 份`),
    ...draft.awards.map(
      (a) => `奖品 ${a.awardId}「${a.title}」：概率 ${pct(a.rate)}，库存 ${a.stock}，规则树 ${a.treeId}，单份成本 ${yuan(a.costFen.minFen)}${a.costFen.maxFen !== a.costFen.minFen ? `～${yuan(a.costFen.maxFen)}` : ""}`,
    ),
    ...draft.weightTiers.map((t) => `权重档位：第 ${t.threshold} 次抽奖只在 ${t.awardIds.join("、")} 里抽`),
    ...(draft.blacklist ? [`黑名单：发奖品 ${draft.blacklist.awardId}，名单 ${draft.blacklist.userIds.length} 人`] : []),
  ];
  return {
    type: "SUBMIT_STRATEGY_CONFIG",
    payload: { rows: stableStringify(rows), extras: stableStringify(extras), expectedConfigHash: NEW_CONFIG_HASH },
    summary: `新建活动「${draft.name}」（${draft.awards.length} 个奖品，${draft.trees.length} 棵规则树）`,
    activityId: ids.activityId,
    expectedAssembly: { total: table.total, cells: Object.fromEntries([...table.cells].map(([id, n]) => [String(id), n])) },
    diff,
  };
}

export function prepareAddStockWith(view: ActivityConfigView, awardId: number, add: number): PreparedCommand {
  const a = view.draft.awards.find((x) => x.awardId === awardId);
  return {
    type: "ADD_STOCK",
    payload: { activityId: String(view.activityId), awardId: String(awardId), add: String(add), expectedConfigHash: view.configHash },
    summary: `活动 ${view.activityId} 奖品 ${awardId} 补库存 ${add} 份`,
    activityId: view.activityId,
    diff: [`奖品 ${awardId}「${a?.title ?? "?"}」库存：${a?.stock ?? "?"} → ${(a?.stock ?? 0) + add}`],
  };
}

export function prepareExtendEndWith(view: ActivityConfigView, newEndAt: string): PreparedCommand {
  const to = toBaseDateTime(newEndAt);
  return {
    type: "EXTEND_END",
    payload: { activityId: String(view.activityId), newEndAt: to, expectedConfigHash: view.configHash },
    summary: `活动 ${view.activityId} 延长到 ${to}（上海时间）`,
    activityId: view.activityId,
    diff: [`结束时间（上海）：${toBaseDateTime(view.draft.endAt)} → ${to}`],
  };
}

function runningOf(draft: StrategyDraft, state: string, now: Date): boolean {
  const t = now.getTime();
  return state === "open" && Date.parse(draft.beginAt) <= t && t < Date.parse(draft.endAt);
}

// 不是 Copilot 建的活动没有成本信息：只用于展示，按 0 填（Copilot 不能改这些活动）
const UNKNOWN_EXTRAS: AwardExtras = { costFen: { minFen: 0, maxFen: 0 }, highValue: false };

function viewOf(activityId: number, rows: BaseConfigRows, configHash: string, managed: boolean, extrasJson: string | null, now: Date): ActivityConfigView {
  const parsed = extrasJson ? (JSON.parse(extrasJson) as Record<string, AwardExtras>) : {};
  const extras = new Map(rows.strategyAward.map((a) => [a.award_id, parsed[String(a.award_id)] ?? UNKNOWN_EXTRAS]));
  const draft = baseRowsToDraft(rows, extras);
  return { activityId, strategyId: rows.strategy.strategy_id, draft, configHash, managed, state: rows.raffleActivity.state, running: runningOf(draft, rows.raffleActivity.state, now) };
}

const ActivityBody = z.object({
  activityId: z.number(),
  rows: BaseConfigRows,
  configHash: z.string(),
  managed: z.boolean(),
  state: z.string().nullish(),
  awardExtras: z.string().nullish(),
});
const NextIds = z.object({ activityId: z.number(), strategyId: z.number(), sku: z.number(), activityCountId: z.number() });

// ---------- 真实底座 ----------

export class BigMarketCopilotPort implements CopilotConfigPort {
  private readonly client: AgentAdapterClient;
  private readonly now: () => Date;
  constructor(client: AgentAdapterClient, now: () => Date = () => new Date()) {
    this.client = client;
    this.now = now;
  }

  async catalog() {
    return z.array(AwardCatalogEntry).parse(await this.client.request("GET", "/agent/v1/copilot/catalog"));
  }

  async simulate(draft: StrategyDraft, b: Parameters<CopilotConfigPort["simulate"]>[1]): Promise<SimulationReport> {
    return simulateCampaign(draft, b);
  }

  async activity(activityId: number): Promise<ActivityConfigView | null> {
    try {
      const body = ActivityBody.parse(await this.client.request("GET", `/agent/v1/copilot/activities/${activityId}`));
      return viewOf(activityId, body.rows, body.configHash, body.managed, body.awardExtras ?? null, this.now());
    } catch (e) {
      if (e instanceof PortError && e.code === "NOT_FOUND") return null;
      throw e;
    }
  }

  async prepareSubmit(draft: StrategyDraft) {
    return prepareSubmitWith(draft, NextIds.parse(await this.client.request("GET", "/agent/v1/copilot/next-ids")));
  }

  async prepareAddStock(view: ActivityConfigView, awardId: number, add: number) {
    return prepareAddStockWith(view, awardId, add);
  }

  async prepareExtendEnd(view: ActivityConfigView, newEndAt: string) {
    return prepareExtendEndWith(view, newEndAt);
  }

  async assembly(strategyId: number) {
    try {
      return AssemblySnapshot.parse(await this.client.request("GET", `/agent/v1/copilot/assembly/${strategyId}`));
    } catch (e) {
      if (e instanceof PortError && e.code === "NOT_FOUND") return null;
      throw e;
    }
  }
}

// ---------- 内存版：同一套行为，给单测和评测用 ----------

interface StoredActivity {
  rows: BaseConfigRows;
  extras: string;
  state: string;
}

// 内存版的内容哈希：不含剩余库存列（和 Java 侧的口径一致，但不要求字节相同，哈希只在同一实现里比较）
function memHash(rows: BaseConfigRows): string {
  const strip = JSON.parse(JSON.stringify(rows)) as BaseConfigRows;
  for (const a of strip.strategyAward) a.award_count_surplus = 0;
  for (const s of strip.raffleActivitySku) s.stock_count_surplus = 0;
  return createHash("sha256").update(stableStringify(strip)).digest("hex");
}

export class InMemoryCopilotPort implements CopilotConfigPort, MarketingCommandPort {
  readonly activities = new Map<number, StoredActivity>();
  readonly executed = new Map<string, CommandResult>();
  private nextId = 900_001;
  private readonly cat: AwardCatalogEntry[];
  private readonly now: () => Date;
  // 不传就只检查"有票据"；评测里可以接上真正的验票
  private readonly verify: ((cmd: CommandEnvelope<Record<string, string>>) => boolean) | undefined;

  constructor(catalog: AwardCatalogEntry[], opts: { now?: () => Date; verify?: (cmd: CommandEnvelope<Record<string, string>>) => boolean } = {}) {
    this.cat = catalog;
    this.now = opts.now ?? (() => new Date());
    this.verify = opts.verify;
  }

  async catalog() {
    return this.cat;
  }

  async simulate(draft: StrategyDraft, b: Parameters<CopilotConfigPort["simulate"]>[1]) {
    return simulateCampaign(draft, b, { replicates: 300 });
  }

  async activity(activityId: number) {
    const a = this.activities.get(activityId);
    return a ? viewOf(activityId, a.rows, memHash(a.rows), true, a.extras, this.now()) : null;
  }

  async prepareSubmit(draft: StrategyDraft) {
    const id = this.nextId;
    return prepareSubmitWith(draft, { activityId: id, strategyId: id, sku: id, activityCountId: id });
  }

  async prepareAddStock(view: ActivityConfigView, awardId: number, add: number) {
    return prepareAddStockWith(view, awardId, add);
  }

  async prepareExtendEnd(view: ActivityConfigView, newEndAt: string) {
    return prepareExtendEndWith(view, newEndAt);
  }

  async assembly(strategyId: number) {
    const a = [...this.activities.values()].find((x) => x.rows.strategy.strategy_id === strategyId);
    if (!a) return null;
    const t = buildArmoryTable(a.rows.strategyAward.map((r) => ({ awardId: r.award_id, rate: Number(r.award_rate) })));
    return { strategyId, total: t.total, algorithm: t.algorithm, cells: Object.fromEntries([...t.cells].map(([id, n]) => [String(id), n])) } as AssemblySnapshot;
  }

  // 命令网关的内存版：白名单、版本号、幂等、票据
  async execute<P>(command: CommandEnvelope<P>): Promise<CommandResult> {
    const cmd = command as unknown as CommandEnvelope<Record<string, string>>;
    const key = cmd.idempotencyKey;
    const prev = this.executed.get(key);
    if (prev && !cmd.dryRun) return { ...prev, status: prev.status === "DONE" ? "ALREADY_DONE" : prev.status };
    const reject = (message: string): CommandResult => ({ status: "REJECTED", idempotencyKey: key, message });
    const p = cmd.payload;
    let apply: () => number;
    if (cmd.type === "SUBMIT_STRATEGY_CONFIG") {
      if (p["expectedConfigHash"] !== NEW_CONFIG_HASH) return reject("已有活动的策略配置冻结");
      const rows = BaseConfigRows.parse(JSON.parse(p["rows"] ?? "{}"));
      const id = rows.raffleActivity.activity_id;
      if (this.activities.has(id)) return reject(`活动 ${id} 已存在`);
      apply = () => {
        this.activities.set(id, { rows, extras: p["extras"] ?? "{}", state: "open" });
        this.nextId = Math.max(this.nextId, id + 1);
        return id;
      };
    } else if (cmd.type === "ADD_STOCK" || cmd.type === "EXTEND_END" || cmd.type === "ROLLBACK_STRATEGY_CONFIG") {
      const id = Number(p["activityId"]);
      const a = this.activities.get(id);
      if (!a) return reject(`活动 ${id} 不是 Copilot 建的`);
      if (memHash(a.rows) !== p["expectedConfigHash"]) return reject("配置已经变了（版本不一致）");
      apply = () => {
        if (cmd.type === "ADD_STOCK") {
          const award = a.rows.strategyAward.find((r) => r.award_id === Number(p["awardId"]))!;
          award.award_count += Number(p["add"]);
          award.award_count_surplus += Number(p["add"]);
        } else if (cmd.type === "EXTEND_END") {
          a.rows.raffleActivity.end_date_time = p["newEndAt"]!;
        } else {
          a.rows.raffleActivity.state = "close";
        }
        return id;
      };
    } else {
      return reject(`命令 ${cmd.type} 不在白名单里`);
    }
    if (cmd.dryRun) return { status: "ACCEPTED", idempotencyKey: key, message: "试执行通过" };
    if (!cmd.approvalTicket || (this.verify && !this.verify(cmd))) return reject("审批票据无效");
    const id = apply();
    const a = this.activities.get(id)!;
    const result: CommandResult = {
      status: "DONE",
      idempotencyKey: key,
      message: "已生效",
      detail: { activityId: id, configHash: memHash(a.rows), assembly: await this.assembly(a.rows.strategy.strategy_id) },
    };
    this.executed.set(key, result);
    return result;
  }
}

