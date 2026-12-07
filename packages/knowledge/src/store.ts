import type { KnowledgeSource, KnowledgeVisibility } from "@marketpilot/contracts";
import { cosine } from "./embed.js";
import { tokenize } from "./segment.js";
import { type ChunkDraft, chunkIdOf, type DocumentDraft } from "./types.js";

// 知识库存储：Postgres 实现在 pg-store.ts；这里是接口和内存实现（单测、CI 里的召回评测用）

export interface StoredChunk extends ChunkDraft {
  chunkId: string;
  docKey: string;
  version: string;
  validFrom: Date;
  validTo: Date | null;
}

export interface SearchFilter {
  scope: KnowledgeVisibility;
  sources?: KnowledgeSource[];
  // 给了活动 id：活动规则只要这场活动的（其他知识源不受影响）
  activityId?: string;
  // 给了时间：取当时生效的版本；不给取当前版本
  at?: Date;
}

export interface UpsertResult {
  changed: boolean;
  version: string;
  chunks: number;
  // 这次重新算了多少条向量（内容没变、只是换了向量模型时也会重算）
  embedded: number;
}

export interface KnowledgeStore {
  // 写入一个文档版本：内容没变什么都不做；变了就让旧版本在 doc.validFrom 失效、写入新版本（旧版本保留）
  upsert(doc: DocumentDraft, embed: (texts: string[]) => Promise<number[][]>, embedModel: string): Promise<UpsertResult>;
  // 文档不再存在：当前版本在 at 失效
  retire(docKey: string, at: Date): Promise<boolean>;
  currentVersion(docKey: string): Promise<{ version: string; validFrom: Date } | null>;
  // 当前生效的文档（按 docKey 前缀，例如 rules:、java:）
  currentDocs(prefix: string): Promise<string[]>;
  exact(keys: string[], f: SearchFilter, limit: number): Promise<string[]>;
  keyword(tokens: string[], f: SearchFilter, limit: number): Promise<string[]>;
  vector(vec: number[], embedModel: string, f: SearchFilter, limit: number): Promise<string[]>;
  get(ids: string[]): Promise<StoredChunk[]>;
}

// 向量化用的文本：标题 + 正文
export function embedText(c: Pick<ChunkDraft, "title" | "content">): string {
  return `${c.title}\n${c.content}`.slice(0, 6000);
}

// 关键词索引用的文本：标题 + 正文 + 精确串
export function indexText(c: Pick<ChunkDraft, "title" | "content" | "exactKeys">): string {
  return `${c.title}\n${c.content}\n${c.exactKeys.join(" ")}`;
}

export function matches(c: StoredChunk, f: SearchFilter): boolean {
  if (f.scope === "PUBLIC" && c.visibility !== "PUBLIC") return false;
  if (f.sources && !f.sources.includes(c.source)) return false;
  if (f.activityId && c.activityId && c.activityId !== f.activityId) return false;
  if (f.at) return c.validFrom <= f.at && (c.validTo === null || c.validTo > f.at);
  return c.validTo === null;
}

interface MemRow extends StoredChunk {
  tokens: string[];
  vec: number[] | null;
  embedModel: string | null;
}

// BM25 参数
const K1 = 1.2;
const B = 0.75;

export class MemoryKnowledgeStore implements KnowledgeStore {
  private readonly rows = new Map<string, MemRow>();

  async upsert(doc: DocumentDraft, embed: (texts: string[]) => Promise<number[][]>, embedModel: string): Promise<UpsertResult> {
    const cur = [...this.rows.values()].filter((r) => r.docKey === doc.docKey && r.validTo === null);
    if (cur.length && cur[0]!.version === doc.version) {
      const stale = cur.filter((r) => r.embedModel !== embedModel);
      if (stale.length) {
        const vecs = await embed(stale.map(embedText));
        stale.forEach((r, i) => {
          r.vec = vecs[i]!;
          r.embedModel = embedModel;
        });
      }
      return { changed: false, version: doc.version, chunks: cur.length, embedded: stale.length };
    }
    const vecs = doc.chunks.length ? await embed(doc.chunks.map(embedText)) : [];
    for (const r of cur) r.validTo = doc.validFrom;
    doc.chunks.forEach((c, i) => {
      const chunkId = chunkIdOf(doc.docKey, doc.version, doc.validFrom, c);
      this.rows.set(chunkId, {
        ...c,
        chunkId,
        docKey: doc.docKey,
        version: doc.version,
        validFrom: doc.validFrom,
        validTo: null,
        tokens: tokenize(indexText(c)),
        vec: vecs[i]!,
        embedModel,
      });
    });
    return { changed: true, version: doc.version, chunks: doc.chunks.length, embedded: doc.chunks.length };
  }

  async retire(docKey: string, at: Date): Promise<boolean> {
    let any = false;
    for (const r of this.rows.values()) {
      if (r.docKey === docKey && r.validTo === null) {
        r.validTo = at;
        any = true;
      }
    }
    return any;
  }

  async currentVersion(docKey: string) {
    const r = [...this.rows.values()].find((x) => x.docKey === docKey && x.validTo === null);
    return r ? { version: r.version, validFrom: r.validFrom } : null;
  }

  async currentDocs(prefix: string): Promise<string[]> {
    return [...new Set([...this.rows.values()].filter((r) => r.docKey.startsWith(prefix) && r.validTo === null).map((r) => r.docKey))];
  }

  async exact(keys: string[], f: SearchFilter, limit: number): Promise<string[]> {
    const want = new Set(keys);
    return [...this.rows.values()]
      .filter((r) => matches(r, f))
      .map((r) => ({ id: r.chunkId, n: r.exactKeys.filter((k) => want.has(k)).length }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, limit)
      .map((x) => x.id);
  }

  async keyword(tokens: string[], f: SearchFilter, limit: number): Promise<string[]> {
    const q = [...new Set(tokens)];
    const docs = [...this.rows.values()].filter((r) => matches(r, f));
    if (!q.length || !docs.length) return [];
    const avg = docs.reduce((s, d) => s + d.tokens.length, 0) / docs.length;
    const df = new Map(q.map((t) => [t, docs.filter((d) => d.tokens.includes(t)).length]));
    return docs
      .map((d) => {
        let s = 0;
        for (const t of q) {
          const tf = d.tokens.filter((x) => x === t).length;
          if (!tf) continue;
          const n = df.get(t)!;
          const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
          s += (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * d.tokens.length) / avg));
        }
        return { id: d.chunkId, s };
      })
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .map((x) => x.id);
  }

  async vector(vec: number[], embedModel: string, f: SearchFilter, limit: number): Promise<string[]> {
    return [...this.rows.values()]
      .filter((r) => matches(r, f) && r.vec && r.embedModel === embedModel)
      .map((r) => ({ id: r.chunkId, s: cosine(vec, r.vec!) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .map((x) => x.id);
  }

  async get(ids: string[]): Promise<StoredChunk[]> {
    return ids.flatMap((id) => {
      const r = this.rows.get(id);
      if (!r) return [];
      const { tokens: _t, vec: _v, embedModel: _m, ...rest } = r;
      return [rest];
    });
  }
}
