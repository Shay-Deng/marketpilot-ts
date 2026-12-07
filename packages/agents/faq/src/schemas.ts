import type { ModelFunction } from "@marketpilot/harness";
import { z } from "zod";

// 规则答疑：模型只能通过这个函数回答（和 RCA 一样，不把自由文本当结论）
export const AnswerArgs = z.object({
  answerable: z.boolean().describe("给出的条款能回答这个问题时填 true；条款里没写的填 false，不要猜"),
  answer: z.string().max(400).describe("给用户的答复，中文，1～3 句话，只复述条款里的内容；answerable=false 时填空字符串"),
  citations: z.array(z.string()).max(3).describe("答复依据的条款 id（照抄 <clause id=...> 里的 id），至少 1 个"),
});
export type AnswerArgs = z.infer<typeof AnswerArgs>;

export const ANSWER_FN: ModelFunction<AnswerArgs> = {
  name: "answer_rule_question",
  description: "按活动规则条款回答用户的问题，并给出依据的条款 id",
  schema: AnswerArgs,
};

// 结构化视图：Mock 模型按它出答复
export interface AnswerView {
  question: string;
  clauses: { chunkId: string; title: string; content: string }[];
}
