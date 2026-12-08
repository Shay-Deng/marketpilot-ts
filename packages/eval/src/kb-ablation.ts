import type { KnowledgeVisibility } from "@marketpilot/contracts";
import { type Embedder, kbModelsFromEnv, type KnowledgeStore, PgKnowledgeStore, Retriever } from "@marketpilot/knowledge";
import pg from "pg";
import { K, type KbCase, type KbCaseResult, LIVE_CASES, runKbCase, summarizeKb } from "./kb.js";

// 召回消融（design.md §召回评测、§检索链路）：同一批 live 用例、同一个真实知识库，逐个关掉检索链路的组成部分，
// 看 Recall@5 / MRR / 首位命中率怎么变，回答"三路召回 + 精排比单路向量好多少"。
//   用法：在能连到知识库 Postgres、带 MODEL_* 环境变量的地方跑（例如 worker 容器里）：
//   node --import tsx packages/eval/src/kb-ablation.ts
// 每个变体都保留代码做的 Query 改写和按事件时间选版本；只拆召回通道和精排。

interface Variant {
  name: string;
  exact: boolean;
  keyword: boolean;
  vector: boolean;
  rerank: boolean;
}

const VARIANTS: Variant[] = [
  { name: "只用向量（朴素 RAG）", exact: false, keyword: false, vector: true, rerank: false },
  { name: "只用关键词（含精确匹配）", exact: true, keyword: true, vector: false, rerank: false },
  { name: "三路召回 + RRF，不精排", exact: true, keyword: true, vector: true, rerank: false },
  { name: "只用向量 + 精排", exact: false, keyword: false, vector: true, rerank: true },
  { name: "三路召回 + RRF + 精排（线上）", exact: true, keyword: true, vector: true, rerank: true },
];

// 关掉的通道直接返回空，其余方法原样转给真实存储
function channels(store: KnowledgeStore, v: Variant): KnowledgeStore {
  const off = async () => [] as string[];
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "exact" && !v.exact) return off;
      if (prop === "keyword" && !v.keyword) return off;
      if (prop === "vector" && !v.vector) return off;
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

// 同一个问题的向量各变体共用一次调用：省钱，也保证变体之间只差在链路上
function cached(embedder: Embedder): Embedder {
  const memo = new Map<string, Promise<number[][]>>();
  return {
    model: embedder.model,
    embed: (texts: string[], signal?: AbortSignal) => {
      const key = texts.join("\u0000");
      if (!memo.has(key)) memo.set(key, embedder.embed(texts, signal));
      return memo.get(key)!;
    },
  } as Embedder;
}

async function main() {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("没有 DATABASE_URL");
  const models = kbModelsFromEnv(process.env);
  if (models.mode !== "real") throw new Error("消融要用真实向量和精排模型：没有配置 MODEL_BASE_URL / MODEL_API_KEY");
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  try {
    const store = new PgKnowledgeStore(pool);
    const embedder = cached(models.embedder);
    const counts = await pool.query<{ source: string; n: string }>(
      "select source, count(*)::text as n from knowledge_chunk where valid_to is null group by source order by source",
    );
    const have = new Set(counts.rows.filter((r) => Number(r.n) > 0).map((r) => r.source));
    const cases: KbCase[] = LIVE_CASES.filter((c) => !c.needs || have.has(c.needs));
    console.log(`━━ 召回消融：${cases.length} 条 live 用例 · 向量 ${embedder.model} · Top ${K}`);
    console.log(`  段落：${counts.rows.map((r) => `${r.source} ${r.n}`).join(" · ")}`);

    const scopeOf = new Map(cases.map((c) => [c.id, c.scope]));
    // 按可见范围拆开：用户问规则（PUBLIC）和员工查排查知识（STAFF）
    const byScope = (results: KbCaseResult[], scope: KnowledgeVisibility) => {
      const rs = results.filter((r) => scopeOf.get(r.id) === scope);
      const n = rs.length || 1;
      return { n: rs.length, recall: rs.reduce((x, r) => x + r.recall, 0) / n, top1: rs.filter((r) => r.rr === 1).length / n };
    };
    const rows: { v: Variant; recall: number; mrr: number; top1: number; pub: string; staff: string }[] = [];
    for (const v of VARIANTS) {
      const port = new Retriever({ store: channels(store, v), embedder, reranker: v.rerank ? models.reranker : null });
      const results: KbCaseResult[] = [];
      for (const c of cases) results.push(await runKbCase(port, c));
      const s = summarizeKb(cases, results);
      const top1 = results.filter((r) => r.rr === 1).length / (results.length || 1);
      // 降级（向量或精排接口失败）会让这一行不可信，单独数出来
      const degraded = results.filter((r) => r.degraded.length > 0).length;
      const fmt = (x: { recall: number; top1: number }) => `${x.recall.toFixed(3)} / ${(x.top1 * 100).toFixed(0)}%`;
      rows.push({ v, recall: s.recallAt5, mrr: s.mrr, top1, pub: fmt(byScope(results, "PUBLIC")), staff: fmt(byScope(results, "STAFF")) });
      console.log(`  ${v.name}：Recall@5 ${s.recallAt5.toFixed(3)} · MRR ${s.mrr.toFixed(3)} · 首位命中 ${(top1 * 100).toFixed(1)}%${degraded ? ` · ⚠️ 降级 ${degraded} 条` : ""}`);
      if (s.misses.length) console.log(`    没进前 ${K}：${s.misses.map((m) => m.id).join("、")}`);
    }

    const nPub = cases.filter((c) => c.scope === "PUBLIC").length;
    console.log(`\n| 变体 | Recall@5 | MRR | 首位命中 | 用户问规则 ${nPub} 条（Recall@5 / 首位） | 员工查排查知识 ${cases.length - nPub} 条 |\n|---|---|---|---|---|---|`);
    for (const r of rows) console.log(`| ${r.v.name} | ${r.recall.toFixed(3)} | ${r.mrr.toFixed(3)} | ${(r.top1 * 100).toFixed(1)}% | ${r.pub} | ${r.staff} |`);
  } finally {
    await pool.end();
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
