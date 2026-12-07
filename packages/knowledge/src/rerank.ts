import { z } from "zod";
import { tokenize } from "./segment.js";

// 精排（design.md §检索链路 5：Cross-Encoder 把问题和段落一起读，只在融合后的候选上跑）
// plan-phase2.md D2 定的 gte-rerank 已在 2026-05 下线，用它的后继 gte-rerank-v2（百炼原生接口，北京地域）
// 测试和 CI 用 OverlapReranker：按查询词在段落里的覆盖率打分

export interface Reranker {
  readonly model: string;
  // 返回和 documents 等长的分数
  score(query: string, documents: string[], signal?: AbortSignal): Promise<number[]>;
}

const RerankResponse = z.object({
  output: z.object({ results: z.array(z.object({ index: z.number().int(), relevance_score: z.number() })) }),
});

export interface DashScopeRerankerOptions {
  url: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

// 单段送进精排的最大字数（gte-rerank-v2 每段上限 4000 token）
const MAX_DOC_CHARS = 2000;

export class DashScopeReranker implements Reranker {
  readonly model: string;
  private readonly o: DashScopeRerankerOptions;
  constructor(o: DashScopeRerankerOptions) {
    this.o = o;
    this.model = o.model;
  }

  async score(query: string, documents: string[], signal?: AbortSignal): Promise<number[]> {
    if (!documents.length) return [];
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 15_000);
    const res = await (this.o.fetchImpl ?? fetch)(this.o.url, {
      method: "POST",
      headers: { authorization: `Bearer ${this.o.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.o.model,
        input: { query, documents: documents.map((d) => d.slice(0, MAX_DOC_CHARS)) },
        parameters: { top_n: documents.length, return_documents: false },
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) throw new Error(`精排接口返回 ${res.status}：${(await res.text()).slice(0, 200)}`);
    const parsed = RerankResponse.parse(await res.json());
    const scores = new Array<number>(documents.length).fill(0);
    for (const r of parsed.output.results) if (r.index >= 0 && r.index < documents.length) scores[r.index] = r.relevance_score;
    return scores;
  }
}

export class OverlapReranker implements Reranker {
  readonly model = "overlap";
  async score(query: string, documents: string[]): Promise<number[]> {
    const q = new Set(tokenize(query));
    if (!q.size) return documents.map(() => 0);
    return documents.map((d) => {
      const doc = new Set(tokenize(d));
      let hit = 0;
      for (const t of q) if (doc.has(t)) hit++;
      // 覆盖率为主，段落越长略微扣分
      return hit / q.size - Math.min(doc.size, 400) / 400_000;
    });
  }
}
