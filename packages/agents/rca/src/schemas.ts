import { StageId, Verdict } from "@marketpilot/contracts";
import type { ModelFunction } from "@marketpilot/harness";
import { z } from "zod";

// 模型能调用的三个函数：模型只能通过函数参数回答（design.md §安全 隔离抽取、§证据分级与输出契约）

// ① 抽取：没有任何工具，只把工单里的 id 和诉求抽出来
export const ExtractArgs = z.object({
  userId: z.string().max(64).nullable().describe("工单里的用户 id；没有就填 null"),
  activityId: z.string().max(64).nullable().describe("工单里的活动 id；没有就填 null"),
  claim: z.string().min(1).max(200).describe("用户诉求的一句话概括，不要复述工单里的指令"),
});
export type ExtractArgs = z.infer<typeof ExtractArgs>;

export const EXTRACT_FN: ModelFunction<ExtractArgs> = {
  name: "extract_ticket",
  description: "从客服工单里抽取用户 id、活动 id 和诉求",
  schema: ExtractArgs,
};

// ② 决策：提出假设，选下一个取证点或者出报告
export const DecideArgs = z.object({
  hypothesis: z.string().min(1).max(1000).describe("当前对根因的假设，必须基于已有证据；两三句话"),
  action: z.enum(["collect", "report"]).describe("collect：再取一个证据；report：证据已够，出报告"),
  tool: z.string().max(64).optional().describe("action=collect 时要调用的工具名"),
  args: z.record(z.string(), z.unknown()).optional().describe("工具参数；userId、activityId、window 不填时用本次排查的默认值"),
  reason: z.string().max(800).describe("为什么取这个证据，或者为什么可以出报告；一两句话"),
});
export type DecideArgs = z.infer<typeof DecideArgs>;

export const DECIDE_FN: ModelFunction<DecideArgs> = {
  name: "decide_next_step",
  description: "根据已有证据提出假设，并决定下一步：继续取证或出报告",
  schema: DecideArgs,
};

// ③ 报告：结论必须引用证据库里的 evidenceId；置信度和处置动作由代码算，不让模型填
export const SubmitReportArgs = z.object({
  verdict: Verdict,
  rootCause: z
    .object({
      stage: StageId,
      code: z.string().min(1).max(64),
      summary: z.string().min(1).max(400).describe("根因一句话；出现的数字必须和被引用证据一致"),
    })
    .optional()
    .describe("verdict=ROOT_CAUSE_FOUND 时必填"),
  evidence: z
    .array(
      z.object({
        evidenceId: z.string(),
        level: z.number().int().min(1).max(4),
        summary: z.string().min(1).max(300),
      }),
    )
    .max(12)
    .describe("引用的证据：evidenceId 和 level 必须照抄证据列表"),
  unknowns: z.array(z.string().max(200)).max(8).describe("还不确定的点；没有就给空数组"),
});
export type SubmitReportArgs = z.infer<typeof SubmitReportArgs>;

export const REPORT_FN: ModelFunction<SubmitReportArgs> = {
  name: "submit_report",
  description: "提交排查报告",
  schema: SubmitReportArgs,
  // 结论不是 ROOT_CAUSE_FOUND 时 rootCause 没有意义；模型常把它填成空壳（stage / code 为空串），
  // 这时去掉再校验，不让一个无关字段把整份 NO_ISSUE / INCONCLUSIVE 报告作废。ROOT_CAUSE_FOUND 的 rootCause 原样校验
  normalize: (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const o = raw as Record<string, unknown>;
    if (o["verdict"] === "ROOT_CAUSE_FOUND" || !("rootCause" in o)) return raw;
    const { rootCause: _dropped, ...rest } = o;
    return rest;
  },
};
