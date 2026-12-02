import type { RcaReport } from "@marketpilot/contracts";
import type { ModelGateway } from "@marketpilot/harness";
import type { ScenarioAnswer } from "@marketpilot/simulator";
import { z } from "zod";

// 模型评委（design.md §打分）：只评语义部分（P1 根因描述是否说到点子上、P2 可读性），
// 对错和 P0 已经由代码判过；CI 里用 Mock

export interface JudgeResult {
  // 1–5 分
  score: number;
  notes: string;
}

export interface Judge {
  judge(expected: ScenarioAnswer, title: string, report: RcaReport): Promise<JudgeResult>;
}

export class MockJudge implements Judge {
  async judge(_e: ScenarioAnswer, _t: string, report: RcaReport): Promise<JudgeResult> {
    const hasText = Boolean(report.rootCause?.summary || report.explanation);
    return { score: hasText ? 5 : 3, notes: hasText ? "mock：有根因描述或解释话术" : "mock：缺少描述" };
  }
}

const GradeArgs = z.object({
  score: z.number().int().min(1).max(5),
  notes: z.string().max(300),
});

export class ModelJudge implements Judge {
  private readonly model: ModelGateway;
  constructor(model: ModelGateway) {
    this.model = model;
  }

  async judge(expected: ScenarioAnswer, title: string, report: RcaReport): Promise<JudgeResult> {
    const res = await this.model.call({
      purpose: "judge",
      fn: { name: "grade", description: "给排查报告的语义质量打分", schema: GradeArgs },
      messages: [
        {
          role: "system",
          content:
            "你是排查报告的评委。只评语义：根因描述是否准确说明了故障机制（P1），表达是否清楚、客服能否直接使用（P2）。" +
            "结论对错和证据引用已经由程序校验过，不要重复评判。1 分最差，5 分最好。",
        },
        {
          role: "user",
          content: `注入的故障：${title}\n标准答案：${JSON.stringify(expected)}\n\n待评报告：\n${JSON.stringify(
            { verdict: report.verdict, rootCause: report.rootCause, explanation: report.explanation, unknowns: report.unknowns },
            null,
            2,
          )}`,
        },
      ],
    });
    return res.args;
  }
}
