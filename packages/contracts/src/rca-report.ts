import { z } from "zod";
import { EvidenceId, EvidenceLevel } from "./evidence.js";
import { StageId } from "./stage.js";

// RCA 输出契约（design.md §证据分级与输出契约；plan.md §3 #1 verdict 用 ROOT_CAUSE_FOUND）
export const VERDICTS = ["ROOT_CAUSE_FOUND", "INCONCLUSIVE", "NO_ISSUE"] as const;
export const Verdict = z.enum(VERDICTS);
export type Verdict = z.infer<typeof Verdict>;

export const Confidence = z.enum(["high", "medium", "low"]);
export type Confidence = z.infer<typeof Confidence>;

export const ReportEvidence = z.object({
  evidenceId: EvidenceId,
  level: EvidenceLevel,
  summary: z.string().min(1),
});
export type ReportEvidence = z.infer<typeof ReportEvidence>;

export const RcaAction = z.object({
  type: z.string().min(1),
  risk: z.enum(["low", "high"]),
  needsApproval: z.boolean(),
  description: z.string().optional(),
  // 可执行动作的业务参数（由代码按断点填写，模型不参与）；审批卡把它原样交给命令网关，票据绑定它的哈希
  payload: z.record(z.string(), z.string()).optional(),
  // 幂等键用业务键（design.md §补偿动作：订单号 + 奖品号），两个 run 排查同一笔中奖也只补一次
  idempotencyKey: z.string().min(1).optional(),
});
export type RcaAction = z.infer<typeof RcaAction>;

export const RcaReport = z
  .object({
    verdict: Verdict,
    rootCause: z
      .object({ stage: StageId, code: z.string().min(1), summary: z.string().min(1) })
      .optional(),
    evidence: z.array(ReportEvidence),
    // 由证据等级算出来，模型填的值会被代码覆盖
    confidence: Confidence,
    actions: z.array(RcaAction),
    unknowns: z.array(z.string()),
    // NO_ISSUE 时给客服的解释话术（代码里的固定模板，模型只能选）。只给客服 / 运营看，不能原样发给用户：
    // 里面会说"奖品售罄""命中黑名单 / 风险名单"这类内部原因
    explanation: z.string().optional(),
    // NO_ISSUE 且命中预期结果时的结果码（本体 expectedOutcomes[].code，例如 SOLD_OUT_FALLBACK）；
    // 全链路无断点时不给。回给用户的答复由代码按它选模板
    expectedCode: z.string().min(1).optional(),
  })
  .refine((r) => r.verdict !== "ROOT_CAUSE_FOUND" || r.rootCause !== undefined, {
    message: "ROOT_CAUSE_FOUND 必须给出 rootCause",
    path: ["rootCause"],
  });
export type RcaReport = z.infer<typeof RcaReport>;
