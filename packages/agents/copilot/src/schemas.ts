import { CopilotIntent, IsoDateTime, SpecPrize, StrategyDraft } from "@marketpilot/contracts";
import type { ModelFunction } from "@marketpilot/harness";
import { z } from "zod";

// 模型只能通过这几个函数回答（design.md §Agent① 流程 1、2、S1）

// 需求抽取：没提到的字段一律填 null，不许猜；缺不缺由代码判断
export const ExtractArgs = z.object({
  intent: CopilotIntent,
  // 改已有活动时：活动号
  activityId: z.number().int().positive().nullable(),
  spec: z.object({
    name: z.string().min(1).max(64).nullable(),
    budgetFen: z.number().int().positive().nullable(),
    beginAt: IsoDateTime.nullable(),
    endAt: IsoDateTime.nullable(),
    expectedParticipants: z.number().int().positive().nullable(),
    maxDrawsPerUser: z.number().int().positive().nullable(),
    avgDrawsPerUser: z.number().positive().nullable(),
    targetWinRate: z.number().gt(0).max(1).nullable(),
    prizes: z.array(SpecPrize).max(10),
    audienceNotes: z.array(z.string().max(200)).max(5),
  }),
  // 补库存
  awardId: z.number().int().positive().nullable(),
  add: z.number().int().positive().nullable(),
  // 延期
  newEndAt: IsoDateTime.nullable(),
  // 模型建议的反问（缺字段时用；代码只取前几条）
  questions: z.array(z.string().max(200)).max(5),
});
export type ExtractArgs = z.infer<typeof ExtractArgs>;

// 真实模型常把没提到的字段直接省略：补成 null / 空数组（无损整理）
function fillNulls(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const r = { ...(raw as Record<string, unknown>) };
  for (const k of ["activityId", "awardId", "add", "newEndAt"]) if (r[k] === undefined) r[k] = null;
  if (r["questions"] === undefined) r["questions"] = [];
  const s = { ...((r["spec"] as Record<string, unknown> | undefined) ?? {}) };
  for (const k of ["name", "budgetFen", "beginAt", "endAt", "expectedParticipants", "maxDrawsPerUser", "avgDrawsPerUser", "targetWinRate"]) if (s[k] === undefined) s[k] = null;
  if (s["prizes"] === undefined) s["prizes"] = [];
  if (s["audienceNotes"] === undefined) s["audienceNotes"] = [];
  r["spec"] = s;
  return r;
}

export const EXTRACT_FN: ModelFunction<ExtractArgs> = {
  name: "extract_campaign",
  description: "把运营的话整理成结构化需求；没提到的字段填 null，不要猜预算、时间、人数",
  schema: ExtractArgs,
  normalize: fillNulls,
};

export const GENERATE_FN: ModelFunction<StrategyDraft> = {
  name: "submit_strategy_draft",
  description: "给出一份完整的抽奖策略配置草案",
  schema: StrategyDraft,
};

// 语义评审（S1）：只提示，不阻断
export const ReviewArgs = z.object({ concerns: z.array(z.string().min(1).max(200)).max(5) });
export type ReviewArgs = z.infer<typeof ReviewArgs>;
export const REVIEW_FN: ModelFunction<ReviewArgs> = {
  name: "review_draft",
  description: "对照运营原始需求，指出方案里没有体现或偏离的地方；没有就返回空数组",
  schema: ReviewArgs,
};
