import { type KnowledgePort, type KnowledgeVisibility, SearchKnowledgeInput, SearchKnowledgeResult } from "@marketpilot/contracts";
import type { AnyTool } from "./registry.js";

// 知识检索工具 searchKnowledge@v1（design.md §什么走 RAG：静态知识走检索，实时状态只走读端口工具）
// 和读端口工具一样走 8 步生命周期；检索到的段落是 L1 背景证据（不是这次故障的证据，不能撑起 ROOT_CAUSE_FOUND）
// 段落正文给模型时截断，完整内容在证据 payload 里

const SNIPPET = 300;

export function createKnowledgeTool(port: KnowledgePort, scope: KnowledgeVisibility = "STAFF"): AnyTool {
  return {
    name: "searchKnowledge",
    version: 1,
    description: "查排查知识库（静态知识）：故障码含义与处置、表结构和字段含义、底座代码方法摘要、活动规则条款、员工确认过的历史结案。不查实时数据",
    input: SearchKnowledgeInput,
    output: SearchKnowledgeResult,
    risk: "read",
    timeoutMs: 20_000,
    idempotent: true,
    concurrencySafe: true,
    cost: 1,
    execute: (args: SearchKnowledgeInput, signal: AbortSignal) => port.search(args, scope, signal),
    summarize: (_args: SearchKnowledgeInput, r: SearchKnowledgeResult) =>
      r.hits.length
        ? `searchKnowledge：命中 ${r.hits.length} 段${r.degraded.length ? `（降级：${r.degraded.join("、")}）` : ""}——${r.hits
            .map((h) => `[${h.chunkId}] ${h.title}：${h.content.slice(0, SNIPPET).replace(/\s+/g, " ")}`)
            .join("；")}`
        : "searchKnowledge：知识库里没有相关段落",
    toEvidence: (args: SearchKnowledgeInput, r: SearchKnowledgeResult) => [
      {
        level: 1,
        stage: null,
        summary: r.hits.length ? `知识库检索「${args.query}」：${r.hits.map((h) => h.title).join("、")}` : `知识库检索「${args.query}」：没有相关段落`,
        payload: r,
      },
    ],
  };
}
