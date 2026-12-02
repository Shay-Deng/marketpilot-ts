import { randomUUID } from "node:crypto";

// 大结果卸载（design.md §执行状态机 大结果卸载；plan.md §3 #15）
// 超过阈值的结果完整落库，模型只拿到开头一段和 resultRef，再用 readResult(ref, range) 分段取

export interface ResultStore {
  put(runId: string, content: string): Promise<string>;
  read(ref: string, offset: number, length: number): Promise<{ chunk: string; total: number } | undefined>;
}

export class InMemoryResultStore implements ResultStore {
  private readonly blobs = new Map<string, string>();

  async put(runId: string, content: string): Promise<string> {
    const ref = `res_${runId}_${randomUUID().slice(0, 8)}`;
    this.blobs.set(ref, content);
    return ref;
  }

  async read(ref: string, offset: number, length: number) {
    const c = this.blobs.get(ref);
    if (c === undefined) return undefined;
    return { chunk: c.slice(offset, offset + length), total: c.length };
  }
}

export interface OffloadResult {
  // 给模型看的部分
  preview: unknown;
  truncated: boolean;
  resultRef?: string;
}

export async function offloadIfLarge(store: ResultStore, runId: string, data: unknown, maxChars: number): Promise<OffloadResult> {
  const json = JSON.stringify(data);
  if (json.length <= maxChars) return { preview: data, truncated: false };
  const resultRef = await store.put(runId, json);
  return {
    preview: { truncatedJsonHead: json.slice(0, maxChars), totalChars: json.length, resultRef },
    truncated: true,
    resultRef,
  };
}
