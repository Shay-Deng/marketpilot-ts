import { readFileSync } from "node:fs";
import type { OpinionLabel } from "@marketpilot/contracts";
import type { Embedder } from "@marketpilot/knowledge";
import type { SampleStore } from "./knn.js";

// 评测语料（文本生成器的模型改写部分，corpus-gen 生成，入库）：种子样本给第 2 级，测试集给评测
export interface CorpusItem {
  id: string;
  label: OpinionLabel;
  text: string;
  injection?: boolean;
}
export interface OpinionCorpus {
  generatedBy: string;
  seed: CorpusItem[];
  test: CorpusItem[];
}

export function loadOpinionCorpus(): OpinionCorpus {
  return JSON.parse(readFileSync(new URL("../corpus/opinion-corpus.json", import.meta.url), "utf8")) as OpinionCorpus;
}

// 种子样本入库；已有的跳过（按 sampleId + 向量模型）
export async function seedSamples(store: SampleStore, embedder: Embedder, seed: CorpusItem[]): Promise<number> {
  if ((await store.count(embedder.model)) >= seed.length) return 0;
  const vecs = await embedder.embed(seed.map((s) => s.text));
  return store.add(
    seed.map((s, i) => ({ sampleId: `seed:${s.id}`, label: s.label, text: s.text, embedding: vecs[i]!, origin: "SEED" as const })),
    embedder.model,
  );
}
