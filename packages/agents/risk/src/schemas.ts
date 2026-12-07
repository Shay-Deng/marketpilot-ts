import { EvidenceId, RiskActionType, RiskVerdict } from "@marketpilot/contracts";
import type { ModelFunction } from "@marketpilot/harness";
import { z } from "zod";

// 研判 Agent 的两个模型函数（design.md §研判 Agent 的内部流程 3–6）：模型只能通过函数参数回答

// 模型能选的只读工具（基础证据由代码固定执行，不在这里）
export const MODEL_TOOLS = ["queryGang", "queryAcquisitionPlans", "queryOpinionSamples", "queryConfigChanges", "queryProfileSample"] as const;
export type ModelToolName = (typeof MODEL_TOOLS)[number];

export const HypothesizeArgs = z.object({
  // 还说得通的结论，以及区分它们要靠哪类证据
  hypotheses: z
    .array(z.object({ verdict: RiskVerdict, why: z.string().max(200), needs: z.string().max(200) }))
    .min(1)
    .max(5),
  // 下一步要调的工具；证据够了填 null
  next: z
    .object({
      tool: z.enum(MODEL_TOOLS),
      args: z.record(z.string(), z.unknown()).default({}),
      // 这一步预期看到什么（代码会对照结果判定预期是否满足）
      expect: z.string().max(200),
    })
    .nullable(),
});
export type HypothesizeArgs = z.infer<typeof HypothesizeArgs>;

export const ReportArgs = z.object({
  verdict: RiskVerdict,
  // 支撑结论的证据 id，只能引用"已有证据"里的
  evidenceIds: z.array(EvidenceId).max(12),
  // 建议动作的类型；名单、会签、时限由代码填
  actions: z.array(RiskActionType).max(4),
  unknowns: z.array(z.string().max(200)).max(5),
  // 事件简报：数字只能来自证据摘要
  summary: z.string().min(1).max(600),
});
export type ReportArgs = z.infer<typeof ReportArgs>;

export const HYPOTHESIZE_FN: ModelFunction<HypothesizeArgs> = {
  name: "plan_next_step",
  description: "列出还说得通的研判结论和区分它们需要的证据，并选择下一步要调用的只读工具；证据已经够了 next 填 null",
  schema: HypothesizeArgs,
};

export const REPORT_FN: ModelFunction<ReportArgs> = {
  name: "submit_risk_brief",
  description: "提交研判报告：结论、引用的证据 id、建议动作类型、没查清的问题和一段事件简报",
  schema: ReportArgs,
};

// 给模型（和 Mock 模型）看的证据视图
export interface EvidenceView {
  evidenceId: string;
  type: string;
  direction: string;
  summary: string;
  metrics: Record<string, unknown>;
}

export interface RiskView {
  alert: string;
  activityId: string;
  window: { from: string; to: string };
  batchSize: number;
  evidence: EvidenceView[];
  hypotheses: string[];
  // 已调过的工具（名字 + 参数）
  calledTools: string[];
  roundsLeft: number;
  // 上一次报告没过校验的原因（退回重写时才有）
  issues: string[];
}
