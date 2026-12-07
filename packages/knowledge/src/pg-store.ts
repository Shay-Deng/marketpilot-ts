import type { KnowledgeSource } from "@marketpilot/contracts";
import type pg from "pg";
import { toTsQuery, toTsVector, tokenize } from "./segment.js";
import { embedText, indexText, type KnowledgeStore, type SearchFilter, type StoredChunk, type UpsertResult } from "./store.js";
import { chunkIdOf, type DocumentDraft } from "./types.js";

// knowledge_chunk 的 Postgres 实现（design.md §检索链路 3；表由 worker 的迁移 5 建）
//   关键词：Intl.Segmenter 分好的词直接写成 tsvector 字面量，查询拼 tsquery，ts_rank 排序（不是严格的 BM25，几千段够用）
//   向量：pgvector HNSW（m=16、ef_construction=64 默认值），查询时 ef_search 调到 100；
//         带过滤时打开 0.8 的迭代扫描，避免过滤掉太多后返回不足 Top K
//   精确：exact_keys 数组重叠

const EF_SEARCH = 100;

interface Row {
  chunk_id: string;
  doc_key: string;
  source: KnowledgeSource;
  anchor: string;
  version: string;
  valid_from: Date;
  valid_to: Date | null;
  visibility: "PUBLIC" | "STAFF";
  activity_id: string | null;
  title: string;
  content: string;
  exact_keys: string[];
  meta: Record<string, unknown>;
}

function toChunk(r: Row): StoredChunk {
  return {
    chunkId: r.chunk_id,
    docKey: r.doc_key,
    source: r.source,
    anchor: r.anchor,
    version: r.version,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    visibility: r.visibility,
    ...(r.activity_id ? { activityId: r.activity_id } : {}),
    title: r.title,
    content: r.content,
    exactKeys: r.exact_keys,
    meta: r.meta,
  };
}

// pgvector 的文本格式
function vecLiteral(v: number[]): string {
  return `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;
}

// 过滤条件拼成 SQL，参数从 $start 开始编号
function where(f: SearchFilter, start: number): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${start + params.length - 1}`;
  };
  if (f.scope === "PUBLIC") parts.push("visibility = 'PUBLIC'");
  if (f.sources?.length) parts.push(`source = ANY(${p(f.sources)}::text[])`);
  if (f.activityId) parts.push(`(activity_id IS NULL OR activity_id = ${p(f.activityId)})`);
  if (f.at) {
    const at = p(f.at.toISOString());
    parts.push(`valid_from <= ${at}::timestamptz AND (valid_to IS NULL OR valid_to > ${at}::timestamptz)`);
  } else {
    parts.push("valid_to IS NULL");
  }
  return { sql: parts.join(" AND "), params };
}

export class PgKnowledgeStore implements KnowledgeStore {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async upsert(doc: DocumentDraft, embed: (texts: string[]) => Promise<number[][]>, embedModel: string): Promise<UpsertResult> {
    const cur = await this.pool.query<{ chunk_id: string; version: string; embed_model: string | null; title: string; content: string }>(
      "SELECT chunk_id, version, embed_model, title, content FROM knowledge_chunk WHERE doc_key = $1 AND valid_to IS NULL",
      [doc.docKey],
    );
    if (cur.rows.length && cur.rows[0]!.version === doc.version) {
      // 内容没变；换了向量模型的段落重新算向量
      const stale = cur.rows.filter((r) => r.embed_model !== embedModel);
      if (stale.length) {
        const vecs = await embed(stale.map((r) => embedText(r)));
        for (let i = 0; i < stale.length; i++) {
          await this.pool.query("UPDATE knowledge_chunk SET embedding = $2::vector, embed_model = $3 WHERE chunk_id = $1", [stale[i]!.chunk_id, vecLiteral(vecs[i]!), embedModel]);
        }
      }
      return { changed: false, version: doc.version, chunks: cur.rows.length, embedded: stale.length };
    }
    // 先算向量再开事务：向量接口失败时库里什么都不变
    const vecs = doc.chunks.length ? await embed(doc.chunks.map(embedText)) : [];
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // 同一文档的并发写入排队（多个 worker 同时刷新同一场活动的规则）
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`kb:${doc.docKey}`]);
      const again = await client.query<{ version: string }>("SELECT version FROM knowledge_chunk WHERE doc_key = $1 AND valid_to IS NULL LIMIT 1", [doc.docKey]);
      if (again.rows[0]?.version === doc.version) {
        await client.query("COMMIT");
        return { changed: false, version: doc.version, chunks: doc.chunks.length, embedded: 0 };
      }
      await client.query("UPDATE knowledge_chunk SET valid_to = $2 WHERE doc_key = $1 AND valid_to IS NULL", [doc.docKey, doc.validFrom.toISOString()]);
      for (let i = 0; i < doc.chunks.length; i++) {
        const c = doc.chunks[i]!;
        await client.query(
          `INSERT INTO knowledge_chunk (chunk_id, doc_key, source, anchor, version, valid_from, visibility, activity_id, title, content, exact_keys, tokens, embedding, embed_model, meta)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::tsvector, $13::vector, $14, $15)
           ON CONFLICT (chunk_id) DO NOTHING`,
          [
            chunkIdOf(doc.docKey, doc.version, doc.validFrom, c),
            doc.docKey,
            c.source,
            c.anchor,
            doc.version,
            doc.validFrom.toISOString(),
            c.visibility,
            c.activityId ?? null,
            c.title,
            c.content,
            c.exactKeys,
            toTsVector(tokenize(indexText(c))),
            vecLiteral(vecs[i]!),
            embedModel,
            JSON.stringify(c.meta ?? {}),
          ],
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    return { changed: true, version: doc.version, chunks: doc.chunks.length, embedded: doc.chunks.length };
  }

  async retire(docKey: string, at: Date): Promise<boolean> {
    const r = await this.pool.query("UPDATE knowledge_chunk SET valid_to = $2 WHERE doc_key = $1 AND valid_to IS NULL", [docKey, at.toISOString()]);
    return (r.rowCount ?? 0) > 0;
  }

  async currentVersion(docKey: string) {
    const r = await this.pool.query<{ version: string; valid_from: Date }>("SELECT version, valid_from FROM knowledge_chunk WHERE doc_key = $1 AND valid_to IS NULL LIMIT 1", [docKey]);
    return r.rows[0] ? { version: r.rows[0].version, validFrom: r.rows[0].valid_from } : null;
  }

  async currentDocs(prefix: string): Promise<string[]> {
    const r = await this.pool.query<{ doc_key: string }>("SELECT DISTINCT doc_key FROM knowledge_chunk WHERE starts_with(doc_key, $1) AND valid_to IS NULL", [prefix]);
    return r.rows.map((x) => x.doc_key);
  }

  async exact(keys: string[], f: SearchFilter, limit: number): Promise<string[]> {
    if (!keys.length) return [];
    const w = where(f, 3);
    const r = await this.pool.query<{ chunk_id: string }>(
      `SELECT chunk_id FROM knowledge_chunk WHERE exact_keys && $1::text[] AND ${w.sql}
       ORDER BY cardinality(ARRAY(SELECT unnest(exact_keys) INTERSECT SELECT unnest($1::text[]))) DESC, cardinality(exact_keys), chunk_id LIMIT $2`,
      [keys, limit, ...w.params],
    );
    return r.rows.map((x) => x.chunk_id);
  }

  async keyword(tokens: string[], f: SearchFilter, limit: number): Promise<string[]> {
    const q = toTsQuery(tokens);
    if (!q) return [];
    const w = where(f, 3);
    const r = await this.pool.query<{ chunk_id: string }>(
      `SELECT chunk_id FROM knowledge_chunk WHERE tokens @@ $1::tsquery AND ${w.sql}
       ORDER BY ts_rank(tokens, $1::tsquery, 1) DESC, chunk_id LIMIT $2`,
      [q, limit, ...w.params],
    );
    return r.rows.map((x) => x.chunk_id);
  }

  async vector(vec: number[], embedModel: string, f: SearchFilter, limit: number): Promise<string[]> {
    const w = where(f, 4);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL hnsw.ef_search = ${EF_SEARCH}`);
      await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
      const r = await client.query<{ chunk_id: string }>(
        `SELECT chunk_id FROM knowledge_chunk WHERE embed_model = $2 AND embedding IS NOT NULL AND ${w.sql}
         ORDER BY embedding <=> $1::vector LIMIT $3`,
        [vecLiteral(vec), embedModel, limit, ...w.params],
      );
      await client.query("COMMIT");
      return r.rows.map((x) => x.chunk_id);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async get(ids: string[]): Promise<StoredChunk[]> {
    if (!ids.length) return [];
    const r = await this.pool.query<Row>(
      "SELECT chunk_id, doc_key, source, anchor, version, valid_from, valid_to, visibility, activity_id, title, content, exact_keys, meta FROM knowledge_chunk WHERE chunk_id = ANY($1::text[])",
      [ids],
    );
    const byId = new Map(r.rows.map((x) => [x.chunk_id, toChunk(x)]));
    return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  }
}

// 方法摘要缓存（knowledge_summary_cache）：方法原文没变就不再调模型
export class PgSummaryCache {
  private readonly pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
  }
  async get(key: string): Promise<string | null> {
    const r = await this.pool.query<{ summary: string }>("SELECT summary FROM knowledge_summary_cache WHERE cache_key = $1", [key]);
    return r.rows[0]?.summary ?? null;
  }
  async put(key: string, summary: string): Promise<void> {
    await this.pool.query("INSERT INTO knowledge_summary_cache (cache_key, summary) VALUES ($1, $2) ON CONFLICT (cache_key) DO UPDATE SET summary = EXCLUDED.summary", [key, summary]);
  }
}
