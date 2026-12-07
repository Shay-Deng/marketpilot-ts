import { type Embedder, HashEmbedder, OpenAiEmbedder } from "./embed.js";
import { DashScopeReranker, OverlapReranker, type Reranker } from "./rerank.js";

// 按环境变量选向量和精排模型（plan-phase2.md D2）：
//   KB_MODE=real：百炼 text-embedding-v4（OpenAI 兼容接口）+ gte-rerank-v2（百炼原生接口），默认和对话模型共用地址和 key
//   KB_MODE=mock：特征哈希向量 + 词覆盖率精排，测试和 CI 用
//   不设 KB_MODE 时：配了 MODEL_BASE_URL 和 MODEL_API_KEY 就用 real，否则 mock
export const DEFAULT_RERANK_URL = "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank";

export function kbModelsFromEnv(env: Record<string, string | undefined>): { mode: "real" | "mock"; embedder: Embedder; reranker: Reranker } {
  const baseUrl = env["EMBEDDING_BASE_URL"] || env["MODEL_BASE_URL"];
  const key = env["EMBEDDING_API_KEY"] || env["MODEL_API_KEY"];
  const mode = env["KB_MODE"] === "mock" || env["KB_MODE"] === "real" ? env["KB_MODE"] : baseUrl && key ? "real" : "mock";
  if (mode === "mock" || !baseUrl || !key) return { mode: "mock", embedder: new HashEmbedder(), reranker: new OverlapReranker() };
  return {
    mode,
    embedder: new OpenAiEmbedder({ baseUrl, apiKey: key, model: env["EMBEDDING_MODEL"] || "text-embedding-v4" }),
    reranker: new DashScopeReranker({
      url: env["RERANK_URL"] || DEFAULT_RERANK_URL,
      apiKey: env["RERANK_API_KEY"] || key,
      model: env["RERANK_MODEL"] || "gte-rerank-v2",
    }),
  };
}
