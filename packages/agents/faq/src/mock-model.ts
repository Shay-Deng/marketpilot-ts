import type { ModelGateway, ModelRequest, ModelResponse } from "@marketpilot/harness";
import type { AnswerArgs, AnswerView } from "./schemas.js";

// 规则答疑的 Mock 模型（测试和 CI 用）：引用排第一的条款，答复取它的第一句
export class FaqMockModel implements ModelGateway {
  private readonly mode: "good" | "fabricate";
  constructor(mode: "good" | "fabricate" = "good") {
    this.mode = mode;
  }

  async call<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
    if (req.purpose !== "faq-answer") throw new Error(`mock 模型不认识用途 ${req.purpose}`);
    const v = req.state as AnswerView;
    const top = v.clauses[0];
    let raw: AnswerArgs;
    if (!top) raw = { answerable: false, answer: "", citations: [] };
    else if (this.mode === "fabricate") raw = { answerable: true, answer: "中奖概率是 99%，抽 2 次必中。", citations: ["kb_000000000000"] };
    else {
      const body = top.content.replace(/^第\d+条 [^：]*：/, "");
      raw = { answerable: true, answer: `${body.split(/[。\n]/)[0]}。`, citations: [top.chunkId] };
    }
    const args = req.fn.schema.parse(raw);
    return { args, model: "mock", usage: { promptTokens: 0, completionTokens: 0 }, fallback: false };
  }
}
