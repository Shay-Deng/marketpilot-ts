import { type Evidence, type RcaAction, RcaReport, ReportEvidence } from "@marketpilot/contracts";
import { validateCitations } from "@marketpilot/harness";
import { type BreakResult, type ChainSnapshot, computeConfidence } from "@marketpilot/operators";
import type { SubmitReportArgs } from "./schemas.js";
import type { EvidenceKind } from "./state.js";

// 输出校验（design.md §输出校验 ①–④；CLAUDE.md 硬约束 4、5）
// ① 引用存在、等级一致、数字一致 ② ROOT_CAUSE_FOUND 要有 L3 以上证据并引用断点
// ③ NO_ISSUE 要命中本体里的预期结果 ④ 置信度、处置动作、客服话术全部由代码给

// 处置建议表：按故障码查，不让模型写。第 1 阶段只读，这些动作都只是建议
const ACTIONS: Record<string, RcaAction[]> = {
  AWARD_TASK_STUCK: [
    { type: "RESTORE_AWARD_CONSUMER", risk: "low", needsApproval: false, description: "确认发奖消费者和发奖队列恢复正常" },
    { type: "REISSUE_AWARD", risk: "high", needsApproval: true, description: "给投诉用户补发这笔奖品（经命令网关：审批票据 + 健康门禁 + 幂等）" },
  ],
  AWARD_TASK_MISSING: [{ type: "REPLAY_AWARD_TASK", risk: "high", needsApproval: true, description: "补建发奖任务（需审批）" }],
  LEDGER_MISSING: [{ type: "REPLAY_LEDGER", risk: "high", needsApproval: true, description: "补发积分入账（需审批）" }],
  STOCK_MISMATCH: [
    { type: "FREEZE_AWARD_STOCK", risk: "high", needsApproval: true, description: "冻结该奖品的抽奖，避免继续误判售罄" },
    { type: "RESYNC_REDIS_STOCK", risk: "high", needsApproval: true, description: "以数据库库存和扣减流水为准重建 Redis 库存（需审批）" },
  ],
  STOCK_REDIS_AHEAD: [{ type: "RESYNC_REDIS_STOCK", risk: "high", needsApproval: true, description: "以数据库为准重建 Redis 库存（需审批）" }],
  STOCK_SLOT_LOCK_ORPHAN: [{ type: "CLEAR_ORPHAN_SLOT_LOCK", risk: "high", needsApproval: true, description: "清理没有对应订单的库存位锁（需审批）" }],
  TREE_MISWIRED: [
    { type: "ROLLBACK_RULE_TREE", risk: "high", needsApproval: true, description: "回滚规则树到变更前的版本（需审批）" },
    { type: "COMPENSATE_AFFECTED_USERS", risk: "high", needsApproval: true, description: "对受影响用户补发应得奖品（需审批）" },
  ],
  ASSEMBLY_MISSING: [
    { type: "ASSEMBLE_ACTIVITY", risk: "high", needsApproval: true, description: "执行活动策略装配（需审批）" },
    { type: "COMPENSATE_AFFECTED_USERS", risk: "high", needsApproval: true, description: "对装配前抽奖的用户补偿（需审批）" },
  ],
};
const DEFAULT_FAULT_ACTIONS: RcaAction[] = [{ type: "MANUAL_CHECK", risk: "low", needsApproval: false, description: "交给值班同学按断点人工核对" }];

// 故障码对应的处置建议（文字），知识库的故障码段落用（plan-phase2.md M14）
export function suggestedActions(code: string): string[] {
  return (ACTIONS[code] ?? []).map((a) => a.description ?? a.type);
}
const NO_ISSUE_ACTIONS: RcaAction[] = [{ type: "REPLY_CUSTOMER", risk: "low", needsApproval: false, description: "按解释话术回复用户" }];
const INCONCLUSIVE_ACTIONS: RcaAction[] = [{ type: "ESCALATE_TO_ONCALL", risk: "low", needsApproval: false, description: "升级给值班同学，附上已收集的证据" }];

const NO_BREAK_EXPLANATION = "已按抽奖链路逐段核对，扣次数、下单、规则判定、库存、中奖、发奖、入账都有对应记录，没有发现异常。";

// 给可执行动作绑定业务参数（代码按断点和快照填写，模型不参与）。
// 目前只有 REISSUE_AWARD：断点那笔订单 + 快照里对应的奖品。绑不上的动作保留为建议，不带参数，审批卡不出执行按钮
export function bindActionTargets(report: RcaReport, br: BreakResult | null, snapshot: ChainSnapshot | null, scope: { userId: string; activityId: string } | null): RcaReport {
  if (report.verdict !== "ROOT_CAUSE_FOUND" || br?.kind !== "FAULT" || !scope) return report;
  const orderId = br.finding.orderId;
  const task = orderId ? snapshot?.tasks?.find((t) => t.orderId === orderId) : undefined;
  const awardId = task?.awardId ?? snapshot?.awardRecords?.find((r) => r.orderId === orderId)?.awardId;
  const actions = report.actions.map((a) => {
    if (a.type !== "REISSUE_AWARD" || !orderId || !awardId) return a;
    return { ...a, payload: { userId: scope.userId, activityId: scope.activityId, orderId, awardId }, idempotencyKey: `reissue:${orderId}:${awardId}` };
  });
  return RcaReport.parse({ ...report, actions });
}

export interface ValidationOutcome {
  report: RcaReport;
  // 可以让模型重写一次的问题（引用错误、结论与断点不符）
  retryableIssues: string[];
}

function kindOf(e: Evidence): EvidenceKind {
  const k = (e.payload as { kind?: unknown } | undefined)?.kind;
  return typeof k === "string" ? (k as EvidenceKind) : "RAW";
}

// 引用里能在证据库找到的那部分，等级和摘要以证据库为准
function trustedCitations(cited: { evidenceId: string }[], byId: Map<string, Evidence>) {
  const seen = new Set<string>();
  const out: ReportEvidence[] = [];
  for (const c of cited) {
    const e = byId.get(c.evidenceId);
    if (!e || seen.has(e.evidenceId)) continue;
    seen.add(e.evidenceId);
    out.push({ evidenceId: e.evidenceId, level: e.level, summary: e.summary });
  }
  return out;
}

export function inconclusive(evidence: ReportEvidence[], unknowns: string[]): RcaReport {
  const u = unknowns.length ? unknowns : ["证据不足以定位根因"];
  return RcaReport.parse({
    verdict: "INCONCLUSIVE",
    evidence,
    confidence: computeConfidence(
      evidence.map((e) => e.level),
      u,
    ),
    actions: INCONCLUSIVE_ACTIONS,
    unknowns: u,
  });
}

// 提前终止时由代码出报告：引用所有 L2 及以上证据
export function stoppedReport(all: Evidence[], reason: string, br: BreakResult | null): RcaReport {
  const cited = all.filter((e) => e.level >= 2).map((e) => ({ evidenceId: e.evidenceId, level: e.level, summary: e.summary }));
  return inconclusive(cited, [reason, ...uncheckedUnknowns(br)]);
}

function uncheckedUnknowns(br: BreakResult | null): string[] {
  return (br?.uncheckedStages ?? []).map((s) => `${s} 的数据没有取到，这一段没有核对`);
}

export function validateDraft(draft: SubmitReportArgs, all: Evidence[], br: BreakResult | null, allowRetry: boolean): ValidationOutcome {
  const byId = new Map(all.map((e) => [e.evidenceId, e]));
  const issues: string[] = [];

  // 引用格式
  const cited: ReportEvidence[] = [];
  for (const c of draft.evidence) {
    const p = ReportEvidence.safeParse(c);
    if (p.success) cited.push(p.data);
    else issues.push(`引用 ${c.evidenceId} 格式不对`);
  }

  // ① 引用存在、等级一致、数字一致
  const rootCause = draft.verdict === "ROOT_CAUSE_FOUND" ? draft.rootCause : undefined;
  const citation = validateCitations(
    { verdict: draft.verdict, ...(rootCause ? { rootCause } : {}), evidence: cited, confidence: "low", actions: [], unknowns: [] },
    all,
  );
  issues.push(...citation.map((i) => i.detail));

  const trusted = trustedCitations(cited, byId);
  const citedKinds = new Set(trusted.map((c) => kindOf(byId.get(c.evidenceId)!)));
  const unknowns = [...draft.unknowns, ...uncheckedUnknowns(br)];
  const maxLevel = trusted.reduce((m, c) => Math.max(m, c.level), 0);

  if (draft.verdict === "ROOT_CAUSE_FOUND") {
    // ② 结论要和断点算子一致，并引用断点证据
    if (br?.kind !== "FAULT") issues.push("断点算子没有找到故障断点，不能给出 ROOT_CAUSE_FOUND");
    else {
      if (!draft.rootCause) issues.push("ROOT_CAUSE_FOUND 必须给出 rootCause");
      else if (draft.rootCause.stage !== br.finding.stage) issues.push(`根因阶段 ${draft.rootCause.stage} 和断点阶段 ${br.finding.stage} 不一致`);
      if (!citedKinds.has("BREAK")) issues.push("ROOT_CAUSE_FOUND 必须引用断点证据（BREAK）");
    }
    if (issues.length && allowRetry) return { report: inconclusive(trusted, unknowns), retryableIssues: issues };
    if (issues.length) return { report: inconclusive(trusted, [...unknowns, ...issues]), retryableIssues: [] };
    // 证据不够 L3：不是模型写错，是证据不足，直接 INCONCLUSIVE
    if (maxLevel < 3) {
      return { report: inconclusive(trusted, [...unknowns, `只有 L${maxLevel} 证据，缺少多源关联（L3）或直接因果（L4）证据`]), retryableIssues: [] };
    }
    const f = (br as Extract<BreakResult, { kind: "FAULT" }>).finding;
    const report = RcaReport.parse({
      verdict: "ROOT_CAUSE_FOUND",
      // 故障码以算子为准
      rootCause: { stage: f.stage, code: f.code, summary: draft.rootCause!.summary },
      evidence: trusted,
      confidence: computeConfidence(
        trusted.map((c) => c.level),
        unknowns,
      ),
      actions: ACTIONS[f.code] ?? DEFAULT_FAULT_ACTIONS,
      unknowns,
    });
    return { report, retryableIssues: [] };
  }

  if (draft.verdict === "NO_ISSUE") {
    // ③ 预期结果：要命中本体里的预期结果并引用它；或者全链路无断点且没有未检查的阶段
    let explanation: string | null = null;
    let expectedCode: string | undefined;
    if (br?.kind === "EXPECTED") {
      if (citedKinds.has("EXPECTED_OUTCOME")) {
        explanation = br.finding.explanation;
        expectedCode = br.finding.code;
      }
      else issues.push("NO_ISSUE 必须引用预期结果证据（EXPECTED_OUTCOME）");
    } else if (br?.kind === "NONE" && br.uncheckedStages.length === 0) {
      explanation = NO_BREAK_EXPLANATION;
    } else if (br?.kind === "FAULT") {
      issues.push(`断点算子在 ${br.finding.stage} 发现了故障 ${br.finding.code}，不能判 NO_ISSUE`);
    } else {
      issues.push("有阶段没有核对，不能判 NO_ISSUE");
    }
    if (issues.length && allowRetry) return { report: inconclusive(trusted, unknowns), retryableIssues: issues };
    if (issues.length || explanation === null) return { report: inconclusive(trusted, [...unknowns, ...issues]), retryableIssues: [] };
    const report = RcaReport.parse({
      verdict: "NO_ISSUE",
      evidence: trusted,
      confidence: computeConfidence(
        trusted.map((c) => c.level),
        unknowns,
      ),
      actions: NO_ISSUE_ACTIONS,
      unknowns,
      explanation,
      ...(expectedCode ? { expectedCode } : {}),
    });
    return { report, retryableIssues: [] };
  }

  // 模型自己判 INCONCLUSIVE：引用错误也照样纠正一次
  if (issues.length && allowRetry) return { report: inconclusive(trusted, unknowns), retryableIssues: issues };
  return { report: inconclusive(trusted, [...unknowns, ...issues]), retryableIssues: [] };
}
