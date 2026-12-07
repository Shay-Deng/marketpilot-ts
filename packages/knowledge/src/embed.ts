import { createHash } from "node:crypto";
import { z } from "zod";
import { tokenize } from "./segment.js";

// 向量模型（plan-phase2.md D2：百炼 text-embedding-v4，OpenAI 兼容接口，和对话模型共用 key）
// 测试和 CI 用 HashEmbedder：按词做特征哈希，语义上等于关键词，但维度和接口一样

export const EMBEDDING_DIM = 1024;

export interface Embedder {
  // 存进库里的模型名：换了向量模型，旧向量不能和新查询比
  readonly model: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

const EmbeddingResponse = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })),
});

export interface OpenAiEmbedderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  dim?: number;
  timeoutMs?: number;
  // 超时、限流、5xx 时每批最多试几次（百炼向量接口偶尔一批要十几秒）
  attempts?: number;
  fetchImpl?: typeof fetch;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 一次最多 10 条（百炼文档：batch size 10）
const BATCH = 10;

export class OpenAiEmbedder implements Embedder {
  readonly model: string;
  private readonly o: OpenAiEmbedderOptions;
  constructor(o: OpenAiEmbedderOptions) {
    this.o = o;
    this.model = `${o.model}/${o.dim ?? EMBEDDING_DIM}`;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      const sorted = await this.batch(batch, signal);
      out.push(...sorted.map((d) => d.embedding));
    }
    return out;
  }

  private async batch(batch: string[], signal?: AbortSignal): Promise<{ embedding: number[] }[]> {
    const attempts = this.o.attempts ?? 3;
    for (let n = 1; ; n++) {
      try {
        const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 15_000);
        const res = await (this.o.fetchImpl ?? fetch)(`${this.o.baseUrl.replace(/\/+$/, "")}/embeddings`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.o.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: this.o.model, input: batch, dimensions: this.o.dim ?? EMBEDDING_DIM, encoding_format: "float" }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!res.ok) {
          const err = new Error(`向量接口返回 ${res.status}：${(await res.text()).slice(0, 200)}`);
          // 4xx（除了限流）是请求本身的问题，重试没用
          throw Object.assign(err, { retryable: res.status === 429 || res.status >= 500 });
        }
        const parsed = EmbeddingResponse.parse(await res.json());
        const sorted = [...parsed.data].sort((a, b) => a.index - b.index);
        if (sorted.length !== batch.length) throw new Error(`向量接口返回 ${sorted.length} 条，请求了 ${batch.length} 条`);
        return sorted;
      } catch (err) {
        // 调用方取消的不重试；超时、网络错误、限流、5xx 重试
        const retryable = !signal?.aborted && (err as { retryable?: boolean }).retryable !== false && !(err instanceof z.ZodError);
        if (!retryable || n >= attempts) throw err;
        await sleep(1000 * n);
      }
    }
  }
}

// 特征哈希：每个词哈希到一个维度和一个符号，L2 归一化
export class HashEmbedder implements Embedder {
  readonly model = `hash/${EMBEDDING_DIM}`;
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const v = new Array<number>(EMBEDDING_DIM).fill(0);
      for (const tok of tokenize(t)) {
        const h = createHash("md5").update(tok).digest();
        const i = h.readUInt32BE(0) % EMBEDDING_DIM;
        v[i]! += h[4]! & 1 ? 1 : -1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
