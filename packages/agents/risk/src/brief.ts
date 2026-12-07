import type { RiskAction, RiskActionType, RiskBrief, RiskEvidenceRef, RiskVerdict } from "@marketpilot/contracts";
import {
  type RiskEvidenceFact,
  type RiskVerdictName,
  allowedActions,
  approvalDeadlineMs,
  riskConfidence,
  riskUrgency,
  selectActionMembers,
  validateRiskVerdict,
} from "@marketpilot/operators";
import type { ReportArgs } from "./schemas.js";
import type { FactRef } from "./state.js";
import type { ContextPayload } from "./tools.js";

// 交报告（design.md §研判 Agent 的内部流程 6、输出校验、紧急程度）：模型只填结论、引用、动作类型和没查清的问题；
// 批次引用、置信度、紧急程度、处置名单、会签、审批时限都由代码填

const asFact = (f: FactRef): RiskEvidenceFact & { evidenceId: string } => ({
  evidenceId: f.evidenceId,
  type: f.type as RiskEvidenceFact["type"],
  direction: f.direction as RiskEvidenceFact["direction"],
  summary: f.summary,
  metrics: f.metrics as RiskEvidenceFact["metrics"],
});

export function checkDraft(draft: ReportArgs, facts: FactRef[]): string[] {
  return validateRiskVerdict(draft.verdict, draft.evidenceIds, facts.map(asFact));
}

export interface BuildBriefInput {
  runId: string;
  draft: ReportArgs | null;
  // 最后一次校验的问题；非空表示改判 INCONCLUSIVE
  issues: string[];
  rewrites: number;
  facts: FactRef[];
  batchRef: string;
  batchSize: number;
  context: ContextPayload | null;
  triggered: boolean;
  hypotheses: string[];
  stopReason: string | null;
  now: Date;
}

export function buildBrief(i: BuildBriefInput): RiskBrief {
  const draft = i.draft;
  const downgraded = draft !== null && i.issues.length > 0;
  const verdict: RiskVerdict = !draft || downgraded ? "INCONCLUSIVE" : draft.verdict;
  const byId = new Map(i.facts.map((f) => [f.evidenceId, f]));
  const cited = (draft?.evidenceIds ?? []).map((id) => byId.get(id)).filter((f): f is FactRef => f !== undefined);
  // 没有可用引用时（查不实、被改判），把有指向的证据都列出来，报告仍然能看出查了什么
  const shown = cited.length ? cited : i.facts.filter((f) => f.direction !== "NEUTRAL");
  const evidence: RiskEvidenceRef[] = shown.map((f) => ({
    evidenceId: f.evidenceId,
    type: f.type as RiskEvidenceRef["type"],
    direction: f.direction as RiskEvidenceRef["direction"],
    summary: f.summary.slice(0, 400),
  }));
  const confidence = riskConfidence(verdict as RiskVerdictName, cited.map(asFact));
  const ctx = i.context;
  const { urgency, reason } = riskUrgency({ verdict: verdict as RiskVerdictName, triggered: i.triggered, highValue: ctx?.highValue ?? null, batchHighValueWins: ctx?.batchHighValueWins ?? 0 });
  const expiresAt = new Date(i.now.getTime() + approvalDeadlineMs(urgency)).toISOString();
  const unknowns = [...(draft?.unknowns ?? [])];
  if (i.stopReason) unknowns.unshift(i.stopReason);
  if (downgraded) unknowns.unshift(`模型结论 ${draft!.verdict} 没过校验，改判为查不实：${i.issues.join("；")}`.slice(0, 200));

  // 动作：结论允许的动作里，主动作（名单 / 联动 RCA）由代码直接带上，其余按模型的建议
  const allowed = allowedActions(verdict as RiskVerdictName);
  const wanted = new Set<RiskActionType>(draft && !downgraded ? draft.actions : []);
  if (verdict === "GANG_REENTRY" || verdict === "ACQUISITION_FRAUD") wanted.add("ADD_TO_RISK_LIST");
  if (verdict === "CONFIG_LOOPHOLE") wanted.add("LINK_RCA");
  if (wanted.has("HOLD_FOR_REVIEW")) unknowns.push("待发放复核：本环境没有启用先复核后发放，没有生成复核建议");
  const citedIds = cited.map((f) => f.evidenceId);
  const actions: RiskAction[] = [];
  const nextId = () => `ra_${i.runId.replace(/^run_/, "").slice(0, 12)}_${actions.length + 1}`;
  const owners = [...new Set((ctx?.plans ?? []).map((p) => p.owner))];
  for (const t of (["ADD_TO_RISK_LIST", "LINK_RCA", "ADJUST_POLICY"] as const).filter((x) => wanted.has(x) && allowed.includes(x))) {
    if (t === "ADD_TO_RISK_LIST") {
      const sel = selectActionMembers(verdict as RiskVerdictName, ctx?.accounts ?? []);
      if (sel.members.length === 0) {
        unknowns.push("批次里没有带群体证据的账号，没有生成名单处置");
        continue;
      }
      const planned = new Set(ctx?.plannedMembers ?? []);
      const coSign = sel.members.some((m) => planned.has(m));
      actions.push({
        actionId: nextId(),
        type: t,
        needsApproval: true,
        summary: `把 ${sel.members.length} 个有群体证据的账号加入本活动风险名单（命中后只发兜底奖，同时写进策略黑名单规则）`,
        members: sel.members,
        memberReasons: sel.reasons,
        requiredApprovals: coSign ? 2 : 1,
        ...(coSign && owners[0] ? { coSigner: owners[0] } : {}),
        expiresAt,
        evidenceIds: citedIds,
      });
    } else if (t === "LINK_RCA") {
      const rep = ctx?.representative;
      if (!rep) continue;
      actions.push({
        actionId: nextId(),
        type: t,
        needsApproval: true,
        summary: `联动 RCA：以 ${rep} 的抽奖为代表，排查配置是否让高价值档的中奖率偏高`,
        members: [rep],
        memberReasons: { [rep]: "批次里高价值中奖最多的账号" },
        requiredApprovals: 1,
        expiresAt,
        evidenceIds: citedIds,
      });
    } else {
      actions.push({
        actionId: nextId(),
        type: t,
        needsApproval: true,
        summary: "调整本活动的准入策略（只记录审批结论，策略由风控运营手动调整）",
        members: [],
        memberReasons: {},
        requiredApprovals: 1,
        expiresAt,
        evidenceIds: citedIds,
      });
    }
  }

  return {
    verdict,
    batchRef: i.batchRef,
    batchSize: i.batchSize,
    evidence,
    actions,
    confidence,
    urgency,
    urgencyReason: reason.slice(0, 300),
    unknowns: unknowns.slice(0, 10).map((u) => u.slice(0, 200)),
    summary: (draft?.summary ?? i.stopReason ?? "没有形成结论").slice(0, 800),
    hypotheses: i.hypotheses.slice(0, 10).map((h) => h.slice(0, 200)),
    validation: { passed: i.issues.length === 0, issues: i.issues, downgraded, rewrites: Math.min(1, i.rewrites) },
  };
}
