import {
  ActivityDrawsResult,
  AcquisitionPlan,
  type AcquisitionPort,
  GET_REGISTRATIONS_MAX,
  LIST_CHANGES_MAX,
  PortError,
  Registration,
  type RiskActionRecord,
  RiskActionRecord as RiskActionRecordSchema,
  type RiskBatchPort,
  RiskChangePage,
  RiskGang,
  RiskProfile,
  type RiskScene,
  type RiskSignalPort,
  type RiskSubjectType,
} from "@marketpilot/contracts";
import { z } from "zod";
import type { AgentAdapterClient } from "../client.js";

// 风控中台、增长系统的端口实现：调 agent-adapter 的 mock 接口（design.md §风控中台接口与数据模型；plan-phase2.md M12）
// 换真实中台时只换这里；返回值一律过契约校验，不合契约按瞬时错误处理（外部数据不可信）

function parse<T>(schema: z.ZodType<T>, raw: unknown, what: string): T {
  const r = schema.safeParse(raw);
  if (!r.success) throw new PortError("TRANSIENT", `${what} 返回值不符合契约：${r.error.issues[0]?.message ?? ""}`);
  return r.data;
}

export class BigMarketRiskSignalPort implements RiskSignalPort {
  private readonly client: AgentAdapterClient;

  constructor(client: AgentAdapterClient) {
    this.client = client;
  }

  async listChanges(sinceSeq: number, limit = LIST_CHANGES_MAX): Promise<RiskChangePage> {
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) throw new PortError("INVALID_ARGS", "sinceSeq 必须是非负整数");
    const n = Math.min(Math.max(1, Math.trunc(limit)), LIST_CHANGES_MAX);
    const raw = await this.client.request("GET", `/agent/v1/risk-platform/changes?sinceSeq=${sinceSeq}&limit=${n}`);
    return parse(RiskChangePage, raw, "listChanges");
  }

  async getProfile(subjectType: RiskSubjectType, subjectValue: string, scene: RiskScene = "MARKETING"): Promise<RiskProfile> {
    const q = new URLSearchParams({ subjectType, subjectValue, scene });
    return parse(RiskProfile, await this.client.request("GET", `/agent/v1/risk-platform/profiles?${q}`), "getProfile");
  }

  async getProfiles(userIds: string[], scene: RiskScene = "MARKETING"): Promise<RiskProfile[]> {
    if (userIds.length === 0) return [];
    if (userIds.length > GET_REGISTRATIONS_MAX) throw new PortError("INVALID_ARGS", `一次最多查 ${GET_REGISTRATIONS_MAX} 个账号`);
    return parse(z.array(RiskProfile), await this.client.request("POST", "/agent/v1/risk-platform/profiles/batch", { subjectValues: userIds, scene }), "getProfiles");
  }

  async getGang(gangId: string): Promise<RiskGang> {
    return parse(RiskGang, await this.client.request("GET", `/agent/v1/risk-platform/gangs/${encodeURIComponent(gangId)}`), "getGang");
  }
}

export class BigMarketAcquisitionPort implements AcquisitionPort {
  private readonly client: AgentAdapterClient;

  constructor(client: AgentAdapterClient) {
    this.client = client;
  }

  async listPlans(q: { activityId?: string; from: string; to: string }): Promise<AcquisitionPlan[]> {
    const p = new URLSearchParams({ from: q.from, to: q.to });
    if (q.activityId) p.set("activityId", q.activityId);
    return parse(z.array(AcquisitionPlan), await this.client.request("GET", `/agent/v1/acquisition/plans?${p}`), "listPlans");
  }

  async getRegistrations(userIds: string[]): Promise<Registration[]> {
    if (userIds.length === 0) return [];
    if (userIds.length > GET_REGISTRATIONS_MAX) throw new PortError("INVALID_ARGS", `一次最多查 ${GET_REGISTRATIONS_MAX} 个用户`);
    return parse(z.array(Registration), await this.client.request("POST", "/agent/v1/acquisition/registrations", { userIds }), "getRegistrations");
  }
}

// 研判读的批次数据（plan-phase2.md M16）：时间窗里抽过奖的账号聚合、本活动研判处置的风险名单
export class BigMarketRiskBatchPort implements RiskBatchPort {
  private readonly client: AgentAdapterClient;

  constructor(client: AgentAdapterClient) {
    this.client = client;
  }

  async activityDraws(activityId: string, from: string, to: string): Promise<ActivityDrawsResult> {
    const q = new URLSearchParams({ activityId, from, to });
    // 要遍历全部分片，给 15 秒
    return parse(ActivityDrawsResult, await this.client.request("GET", `/agent/v1/risk/activity-draws?${q}`, undefined, 15_000), "activityDraws");
  }

  async activeRiskActions(activityId: string): Promise<RiskActionRecord[]> {
    return this.riskActions(activityId, true);
  }

  async riskActions(activityId: string, activeOnly: boolean): Promise<RiskActionRecord[]> {
    const q = new URLSearchParams({ activityId, activeOnly: String(activeOnly) });
    return parse(z.array(RiskActionRecordSchema), await this.client.request("GET", `/agent/v1/risk/actions?${q}`), "riskActions");
  }
}
