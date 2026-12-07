import {
  type KnowledgeHit,
  type KnowledgePort,
  type KnowledgeVisibility,
  SearchKnowledgeInput,
  SearchKnowledgeResult,
} from "@marketpilot/contracts";
import type { Embedder } from "./embed.js";
import type { Reranker } from "./rerank.js";
import { rewriteQuery } from "./rewrite.js";
import { rrf } from "./rrf.js";
import { tokenize } from "./segment.js";
import type { KnowledgeStore, SearchFilter } from "./store.js";

// 检索链路（design.md §检索链路）：
//   ① Query 改写（代码）→ ② 按事件时间选版本 → ③ 精确 / 关键词 / 向量三路召回（关键词、向量各 Top 50）
//   → ④ RRF 融合 → ⑤ Cross-Encoder 精排 → 取 Top K（默认 5）
// 向量接口失败只走关键词（降级 VECTOR），精排失败按 RRF 顺序（降级 RERANK）；两种降级都写进结果

export interface RetrieverOptions {
  store: KnowledgeStore;
  embedder: Embedder;
  reranker: Reranker | null;
  // 每路召回多少
  recallK?: number;
  // 融合后取多少进精排
  rerankK?: number;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class Retriever implements KnowledgePort {
  private readonly o: Required<Omit<RetrieverOptions, "log" | "reranker">> & Pick<RetrieverOptions, "log" | "reranker">;
  constructor(o: RetrieverOptions) {
    this.o = { recallK: 50, rerankK: 20, now: () => new Date(), ...o };
  }

  async search(input: SearchKnowledgeInput, scope: KnowledgeVisibility, signal?: AbortSignal): Promise<SearchKnowledgeResult> {
    const q = SearchKnowledgeInput.parse(input);
    const rw = rewriteQuery(q.query);
    // 查询里只提到一场活动时，按这场活动过滤规则
    const activityId = q.activityId ?? (rw.activityIds.length === 1 ? rw.activityIds[0] : undefined);
    const f: SearchFilter = {
      scope,
      ...(q.sources ? { sources: q.sources } : {}),
      ...(activityId ? { activityId } : {}),
      ...(q.at ? { at: new Date(q.at) } : {}),
    };
    const degraded: ("VECTOR" | "RERANK")[] = [];
    const { store, embedder, recallK } = this.o;
    // 检索时向量最多等 8 秒（含向量接口自己的重试），超时就只走关键词，不拖慢答疑
    const vecDeadline = AbortSignal.timeout(8_000);

    const [exact, keyword, vector] = await Promise.all([
      store.exact(rw.exactKeys, f, recallK),
      store.keyword(tokenize(rw.text), f, recallK),
      embedder
        .embed([rw.text], signal ? AbortSignal.any([signal, vecDeadline]) : vecDeadline)
        .then(([v]) => store.vector(v!, embedder.model, f, recallK))
        .catch((e: unknown) => {
          degraded.push("VECTOR");
          this.o.log?.("向量召回失败，只走关键词", { error: String(e) });
          return [] as string[];
        }),
    ]);

    const fused = rrf({ exact, keyword, vector }).slice(0, this.o.rerankK);
    let chunks = await store.get(fused.map((x) => x.id));
    // 存储层已经按可见范围过滤；这里再兜一次，PUBLIC 范围绝不返回员工可见的段落
    if (scope === "PUBLIC") chunks = chunks.filter((c) => c.visibility === "PUBLIC");
    const fusedById = new Map(fused.map((x) => [x.id, x]));

    let scored = chunks.map((c) => ({ c, score: fusedById.get(c.chunkId)!.score }));
    if (this.o.reranker && chunks.length > 1) {
      try {
        // 精排也用改写后的文本：原话在前，追加的规范说法帮精排对上规范条款
        const s = await this.o.reranker.score(rw.text, chunks.map((c) => `${c.title}\n${c.content}`), signal);
        scored = chunks.map((c, i) => ({ c, score: s[i]! })).sort((a, b) => b.score - a.score);
      } catch (e) {
        degraded.push("RERANK");
        this.o.log?.("精排失败，按 RRF 顺序", { error: String(e) });
      }
    }

    const hits: KnowledgeHit[] = scored.slice(0, q.topK).map(({ c, score }) => {
      const r = fusedById.get(c.chunkId)!.ranks;
      return {
        chunkId: c.chunkId,
        source: c.source,
        anchor: c.anchor,
        title: c.title,
        content: c.content,
        version: c.version,
        validFrom: c.validFrom.toISOString(),
        ranks: { exact: r["exact"] ?? null, keyword: r["keyword"] ?? null, vector: r["vector"] ?? null },
        score: Number(score.toFixed(6)),
      };
    });
    return SearchKnowledgeResult.parse({
      dataAsOf: this.o.now().toISOString(),
      rewritten: rw.text,
      entities: [...rw.activityIds, ...rw.exactKeys],
      hits,
      degraded,
    });
  }
}
