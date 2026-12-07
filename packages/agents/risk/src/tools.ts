import {
  type AcquisitionPlan,
  type AcquisitionPort,
  type MarketingReadPort,
  PortError,
  type Registration,
  type RiskBatchPort,
  type RiskOpinionPort,
  type RiskProfile,
  type RiskSignalPort,
  type UserDrawStats,
} from "@marketpilot/contracts";
import type { AnyTool, EvidenceDraft } from "@marketpilot/harness";
import { type BatchAccount, type RiskEvidenceFact, baseRiskEvidence, selectRiskBatch } from "@marketpilot/operators";
import { z } from "zod";

// 研判的只读工具（design.md §研判 Agent 的内部流程 2、4）：都走 8 步生命周期。
// riskBaseline 是代码固定执行的基础证据，不给模型；其余 5 个给模型选。
// 工具按批次返回聚合结果，不把账号明细交给模型；每个结果由代码判定证据指向（SUSPICIOUS / BENIGN / NEUTRAL）

export interface RiskPorts {
  batch: RiskBatchPort;
  signal: RiskSignalPort;
  acquisition: AcquisitionPort;
  read?: MarketingReadPort;
  opinion?: RiskOpinionPort;
}

// 工具共享的本次 run 上下文：活动、时间窗；批次在基础证据之后填上（checkpoint 恢复后由图从 State 重新填）
export interface RiskToolContext {
  activityId: string;
  window: { from: string; to: string };
  members: Set<string>;
}

const MIN = 60_000;
// 中奖率基线最少要多少次抽奖
export const MIN_BASELINE_DRAWS = 200;
const CHUNK = 500;

// 证据 payload：kind 区分批次 / 证据事实 / 原始结果；riskType + direction 由代码写
export interface FactPayload {
  kind: "FACT";
  riskType: RiskEvidenceFact["type"];
  direction: RiskEvidenceFact["direction"];
  metrics: RiskEvidenceFact["metrics"];
  detail?: unknown;
}

export interface BatchPayload {
  kind: "BATCH";
  members: string[];
  reasons: Record<string, string>;
}

// 代码后面要用的研判上下文（处置名单、会签、紧急程度、联动 RCA），不给模型
export interface ContextPayload {
  kind: "CONTEXT";
  plans: { planId: string; owner: string }[];
  highValue: BaselineResult["highValue"];
  batchHighValueWins: number;
  representative: string | null;
  plannedMembers: string[];
  accounts: BatchAccount[];
}

function factDraft(f: RiskEvidenceFact, detail?: unknown): EvidenceDraft {
  const payload: FactPayload = { kind: "FACT", riskType: f.type, direction: f.direction, metrics: f.metrics, ...(detail === undefined ? {} : { detail }) };
  return { level: f.direction === "SUSPICIOUS" ? 2 : 1, stage: null, summary: `[${f.type}·${f.direction}] ${f.summary}`, payload };
}

async function chunked<T>(ids: string[], f: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(...(await f(ids.slice(i, i + CHUNK))));
  return out;
}

function toAccount(userId: string, d: UserDrawStats | undefined, p: RiskProfile | undefined, r: Registration | undefined): BatchAccount {
  return {
    userId,
    draws: d ? { draws: d.draws, highValueWins: d.highValueWins, firstDrawAtMs: Date.parse(d.firstDrawAt), lastDrawAtMs: Date.parse(d.lastDrawAt), gapsMs: d.gapsMs } : null,
    registration: r
      ? {
          registeredAtMs: Date.parse(r.registeredAt),
          planId: r.planId,
          channelCode: r.channelCode,
          deviceId: r.deviceId,
          deviceModel: r.deviceModel,
          ipSegment: r.ipSegment,
          phoneKind: r.phoneKind,
          addressKey: r.addressKey,
          addressVariant: r.addressVariant,
          activeDays7d: r.activeDays7d,
        }
      : null,
    profile:
      p && (p.scene === "MARKETING" || p.scene === "ALL") && (p.expireAt === null || Date.parse(p.expireAt) > Date.now())
        ? { level: p.riskLevel, labels: p.riskLabels, gangId: p.gangId, strategyVersion: p.strategyVersion, updatedAtMs: Date.parse(p.updatedAt), status: p.status, score: p.riskScore }
        : null,
  };
}

// ---------- 基础证据（代码固定执行） ----------

export const BaselineArgs = z.object({ activityId: z.string(), from: z.iso.datetime(), to: z.iso.datetime() });
export type BaselineArgs = z.infer<typeof BaselineArgs>;

export interface BaselineResult {
  members: string[];
  reasons: Record<string, string>;
  facts: RiskEvidenceFact[];
  drawers: number;
  truncated: boolean;
  plans: { planId: string; owner: string }[];
  highValue: { total: number; remaining: number; wonLast10m: number } | null;
  batchHighValueWins: number;
  // 联动 RCA 的代表用户：批次里高价值中奖最多、其次抽奖最多的账号
  representative: string | null;
  // 名单里各账号是否属于拉新计划（会签用）
  plannedMembers: string[];
  // 代码选处置名单要用的批次明细（只进证据库，不给模型）
  accounts: BatchAccount[];
}

export async function computeBaseline(ports: RiskPorts, a: BaselineArgs, nowMs: number): Promise<BaselineResult> {
  const draws = await ports.batch.activityDraws(a.activityId, a.from, a.to);
  const drawers = draws.users.map((u) => u.userId);
  const profiles = await chunked(drawers, (p) => ports.signal.getProfiles(p, "MARKETING"));
  const regs = await chunked(drawers, (p) => ports.acquisition.getRegistrations(p));
  const listed = new Set((await ports.batch.activeRiskActions(a.activityId)).map((r) => r.userId));
  const byP = new Map(profiles.map((p) => [p.subjectValue, p]));
  const byR = new Map(regs.map((r) => [r.userId, r]));
  const byD = new Map(draws.users.map((d) => [d.userId, d]));
  const all = drawers.map((u) => toAccount(u, byD.get(u), byP.get(u), byR.get(u)));
  const batch = selectRiskBatch({ accounts: all, window: { fromMs: Date.parse(a.from), toMs: Date.parse(a.to) }, listed, nowMs });
  const inBatch = new Set(batch.members);
  const accounts = all.filter((x) => inBatch.has(x.userId));

  // 中奖率基线：批次以外的账号；窗口内不足 MIN_BASELINE_DRAWS 次就往前看 24 小时
  // （几十次抽奖的中奖率波动太大，拿来做二项检验会把正常批次判成显著偏高）
  let population = draws.users.filter((u) => !inBatch.has(u.userId));
  if (population.reduce((s, u) => s + u.draws, 0) < MIN_BASELINE_DRAWS) {
    const wide = await ports.batch.activityDraws(a.activityId, new Date(Date.parse(a.to) - 24 * 60 * MIN).toISOString(), a.to);
    population = wide.users.filter((u) => !inBatch.has(u.userId));
  }
  const pop = { draws: population.reduce((s, u) => s + u.draws, 0), highValueWins: population.reduce((s, u) => s + u.highValueWins, 0) };

  // 和时间窗有交集的拉新计划
  let plans: AcquisitionPlan[] = [];
  try {
    plans = await ports.acquisition.listPlans({ activityId: a.activityId, from: a.from, to: a.to });
  } catch (e) {
    if (!(e instanceof PortError && e.code === "NOT_FOUND")) throw e;
  }
  const gangIds = [...new Set(accounts.map((x) => x.profile?.gangId).filter((g): g is string => !!g))].slice(0, 3);
  const gangs = new Map<string, { size: number; firstSeenAtMs: number }>();
  for (const g of gangIds) {
    try {
      const info = await ports.signal.getGang(g);
      gangs.set(g, { size: info.size, firstSeenAtMs: Date.parse(info.firstSeenAt) });
    } catch (e) {
      if (!(e instanceof PortError && e.code === "NOT_FOUND")) throw e;
    }
  }
  const facts = accounts.length ? baseRiskEvidence({ accounts, population: pop, plans: plans.map((p) => ({ planId: p.planId, owner: p.owner })), gangs, nowMs }) : [];

  // 紧急程度：高价值奖品最近 10 分钟被抽走多少
  const tenFrom = new Date(Math.max(Date.parse(a.to) - 10 * MIN, Date.parse(a.to) - 24 * 60 * MIN)).toISOString();
  const recent = await ports.batch.activityDraws(a.activityId, tenFrom, a.to);
  const wonLast10m = recent.users.reduce((s, u) => s + u.highValueWins, 0);
  const batchHighValueWins = accounts.reduce((s, x) => s + (x.draws?.highValueWins ?? 0), 0);
  const rep = [...accounts].sort((x, y) => (y.draws?.highValueWins ?? 0) - (x.draws?.highValueWins ?? 0) || (y.draws?.draws ?? 0) - (x.draws?.draws ?? 0))[0];
  const planIds = new Set(plans.map((p) => p.planId));
  return {
    members: batch.members,
    reasons: batch.reasons,
    facts,
    drawers: drawers.length,
    truncated: draws.truncated,
    plans: plans.map((p) => ({ planId: p.planId, owner: p.owner })),
    highValue: { total: draws.highValueStock.total, remaining: draws.highValueStock.remaining, wonLast10m },
    batchHighValueWins,
    representative: rep?.userId ?? null,
    plannedMembers: accounts.filter((x) => x.registration?.planId && planIds.has(x.registration.planId)).map((x) => x.userId),
    accounts,
  };
}

export function createBaselineTool(ports: RiskPorts, now: () => Date): AnyTool {
  return {
    name: "riskBaseline",
    version: 1,
    description: "基础证据（代码固定执行）：取批次，算注册、设备、团伙、节奏、拉新、中奖率、画像、网络八类聚合证据",
    input: BaselineArgs,
    risk: "read",
    timeoutMs: 60_000,
    idempotent: true,
    concurrencySafe: true,
    cost: 1,
    execute: (args: BaselineArgs) => computeBaseline(ports, args, now().getTime()),
    summarize: (_a: BaselineArgs, r: BaselineResult) => `基础证据：窗口内 ${r.drawers} 个账号抽过奖，批次 ${r.members.length} 个；${r.facts.map((f) => `${f.type}·${f.direction}`).join("、")}`,
    toEvidence: (_a: BaselineArgs, r: BaselineResult) => {
      const batch: BatchPayload = { kind: "BATCH", members: r.members, reasons: r.reasons };
      const context: ContextPayload = {
        kind: "CONTEXT",
        plans: r.plans,
        highValue: r.highValue,
        batchHighValueWins: r.batchHighValueWins,
        representative: r.representative,
        plannedMembers: r.plannedMembers,
        accounts: r.accounts,
      };
      return [
        { level: 1, stage: null, summary: `批次：${r.members.length} 个账号（窗口内共 ${r.drawers} 个账号抽过奖${r.truncated ? "，已截断" : ""}）`, payload: batch },
        { level: 1, stage: null, summary: "研判上下文（代码选处置名单、算紧急程度用）", payload: context },
        ...r.facts.map((f) => factDraft(f)),
      ];
    },
  };
}

// ---------- 模型可选的只读工具 ----------

const NoArgs = z.object({}).strict();

export function createModelTools(ports: RiskPorts, ctx: RiskToolContext): AnyTool[] {
  const base = { version: 1, risk: "read" as const, timeoutMs: 15_000, idempotent: true, concurrencySafe: true, cost: 1 };
  const tools: AnyTool[] = [];

  const GangArgs = z.object({ gangId: z.string().min(1).max(64) });
  tools.push({
    ...base,
    name: "queryGang",
    description: "查中台团伙概况：规模、主要手法、共用设备 / IP 段 / 地址数（只计数）、首次发现和最近活跃时间",
    input: GangArgs,
    execute: (a: z.infer<typeof GangArgs>) => ports.signal.getGang(a.gangId),
    summarize: (a: z.infer<typeof GangArgs>, g: Awaited<ReturnType<RiskSignalPort["getGang"]>>) =>
      `团伙 ${a.gangId}：${g.size} 个账号，${g.sharedDevices} 台共用设备，首次发现 ${g.firstSeenAt.slice(0, 10)}，状态 ${g.status}`,
    toEvidence: (a: z.infer<typeof GangArgs>, g: Awaited<ReturnType<RiskSignalPort["getGang"]>>) => {
      const ageDays = Math.round((Date.parse(ctx.window.to) - Date.parse(g.firstSeenAt)) / 86_400_000);
      const sus = g.status === "ACTIVE" && g.size >= 5;
      return [
        factDraft(
          {
            type: "GANG_LINK",
            direction: sus ? "SUSPICIOUS" : "NEUTRAL",
            summary: `团伙 ${a.gangId} 规模 ${g.size}、手法 ${g.mainLabels.join("、")}、共用设备 ${g.sharedDevices} 台，${ageDays} 天前首次识别，状态 ${g.status}`,
            metrics: { size: g.size, sharedDevices: g.sharedDevices, ageDays, active: g.status === "ACTIVE" },
          },
          g,
        ),
      ];
    },
  });

  tools.push({
    ...base,
    name: "queryAcquisitionPlans",
    description: "查这个活动在研判时间窗内报备的拉新计划（渠道码、推广员、区域、时间窗、预计规模、负责人）",
    input: NoArgs,
    execute: () => ports.acquisition.listPlans({ activityId: ctx.activityId, from: ctx.window.from, to: ctx.window.to }),
    summarize: (_a: unknown, ps: AcquisitionPlan[]) => (ps.length ? ps.map((p) => `${p.planId}（${p.promoter}，${p.region}，预计 ${p.expectedSize} 人，负责人 ${p.owner}）`).join("；") : "时间窗内没有报备的拉新计划"),
    toEvidence: (_a: unknown, ps: AcquisitionPlan[]) => [
      factDraft(
        {
          type: "ACQUISITION",
          direction: "NEUTRAL",
          summary: ps.length ? `时间窗内有 ${ps.length} 个报备的拉新计划：${ps.map((p) => `${p.planId}（${p.region}，预计 ${p.expectedSize} 人，负责人 ${p.owner}）`).join("；")}` : "时间窗内没有报备的拉新计划",
          metrics: { plans: ps.length, expected: ps.reduce((s, p) => s + p.expectedSize, 0) },
        },
        ps,
      ),
    ],
  });

  const OpinionArgs = z.object({ label: z.enum(["EXPLOIT_LEAK", "RISK_APPEAL", "RATE_DOUBT", "NOT_RECEIVED"]) });
  type OpinionOut = Awaited<ReturnType<RiskOpinionPort["samples"]>>;
  tools.push({
    ...base,
    name: "queryOpinionSamples",
    description: "查同时段这个活动的舆情样本：某个标签（攻略外传 EXPLOIT_LEAK / 风控申诉 RISK_APPEAL / 质疑中奖率 RATE_DOUBT / 未到账 NOT_RECEIVED）的文本数、人数和几条原文",
    input: OpinionArgs,
    execute: async (a: z.infer<typeof OpinionArgs>) => {
      if (!ports.opinion) throw new PortError("NOT_FOUND", "舆情数据源没有接入");
      const from = new Date(Date.parse(ctx.window.from) - 60 * MIN).toISOString();
      return ports.opinion.samples(ctx.activityId, a.label, from, ctx.window.to);
    },
    summarize: (a: z.infer<typeof OpinionArgs>, r: OpinionOut) => `舆情 ${a.label}：${r.texts} 条、${r.users} 人`,
    toEvidence: (a: z.infer<typeof OpinionArgs>, r: OpinionOut) => [
      factDraft(
        {
          type: "TEXT",
          direction: a.label === "EXPLOIT_LEAK" && r.users >= 3 ? "SUSPICIOUS" : "NEUTRAL",
          summary: `同时段（含前 1 小时）舆情「${a.label}」${r.texts} 条、${r.users} 人${r.examples.length ? `，例如：${r.examples.slice(0, 2).map((t) => `“${t.slice(0, 40)}”`).join(" ")}` : ""}`,
          metrics: { label: a.label, texts: r.texts, users: r.users },
        },
        r,
      ),
    ],
  });

  interface ChangesOut {
    changes: { at: string; summary: string }[];
  }
  tools.push({
    ...base,
    name: "queryConfigChanges",
    description: "查这个活动在研判时间窗内（含前 2 小时）的配置变更和运维事件（权重档位、库存、黑名单、规则树等）",
    input: NoArgs,
    execute: async (): Promise<ChangesOut> => {
      if (!ports.read) throw new PortError("NOT_FOUND", "活动配置读端口没有接入");
      const from = Date.parse(ctx.window.from) - 120 * MIN;
      const to = Date.parse(ctx.window.to);
      const cfg = await ports.read.getActivityConfig({ activityId: ctx.activityId });
      const changes = cfg.changes.filter((c) => Date.parse(c.at) >= from && Date.parse(c.at) <= to).map((c) => ({ at: c.at, summary: c.summary }));
      return { changes };
    },
    summarize: (_a: unknown, r: ChangesOut) => (r.changes.length ? r.changes.map((c) => `${c.at.slice(11, 19)} ${c.summary}`).join("；") : "时间窗内没有配置变更"),
    toEvidence: (_a: unknown, r: ChangesOut) => {
      // 改了概率、权重档位、规则树的变更才算"可能造成中奖率异常"
      const risky = r.changes.filter((c) => /权重|rule_weight|概率|规则树|rate|档位/i.test(c.summary));
      return [
        factDraft(
          {
            type: "CONFIG",
            direction: risky.length ? "SUSPICIOUS" : "NEUTRAL",
            summary: r.changes.length ? `时间窗内（含前 2 小时）有 ${r.changes.length} 条配置变更${risky.length ? `，其中 ${risky.length} 条改了概率 / 权重档位：${risky[0]!.summary.slice(0, 80)}` : ""}` : "时间窗内（含前 2 小时）没有配置变更",
            metrics: { changes: r.changes.length, risky: risky.length },
          },
          r,
        ),
      ];
    },
  });

  const ProfileArgs = z.object({ userId: z.string().min(1).max(128) });
  tools.push({
    ...base,
    name: "queryProfileSample",
    description: "查批次里某一个账号的中台画像（风险分、标签、命中原因、策略版本），只能查批次内的账号",
    input: ProfileArgs,
    precondition: (a: z.infer<typeof ProfileArgs>) => (ctx.members.has(a.userId) ? null : `${a.userId} 不在本次研判的批次里`),
    execute: (a: z.infer<typeof ProfileArgs>) => ports.signal.getProfile("ACCOUNT", a.userId, "MARKETING"),
    summarize: (a: z.infer<typeof ProfileArgs>, p: RiskProfile) => `${a.userId}：${p.riskLevel}（${p.riskScore} 分），${p.riskLabels.join("、")}；${p.hitReasons.map((h) => h.desc).join("；")}`,
    toEvidence: (a: z.infer<typeof ProfileArgs>, p: RiskProfile) => [
      factDraft(
        {
          type: "PROFILE",
          direction: "NEUTRAL",
          summary: `${a.userId} 的中台画像：${p.riskLevel}（${p.riskScore} 分）、标签 ${p.riskLabels.join("、")}、命中原因 ${p.hitReasons.map((h) => h.desc).join("；").slice(0, 120)}、策略版本 ${p.strategyVersion ?? "-"}`,
          metrics: { level: p.riskLevel, score: p.riskScore, version: p.version },
        },
        p,
      ),
    ],
  });
  return tools;
}
