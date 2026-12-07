import type { OpinionLabel } from "@marketpilot/contracts";
import { cosine } from "@marketpilot/knowledge";

// 第 2 级：已标注样本的 kNN（design §分类）。样本来自两处：种子样本、人审过的模型分类结果（审过立即生效）

export interface Neighbor {
  sampleId: string;
  label: OpinionLabel;
  text: string;
  sim: number;
}

export interface SampleStore {
  // 按余弦相似度取最近的 k 个；只比同一个向量模型的样本
  nearest(vec: number[], embedModel: string, k: number): Promise<Neighbor[]>;
  add(samples: { sampleId: string; label: OpinionLabel; text: string; embedding: number[]; origin: "SEED" | "REVIEWED" }[], embedModel: string): Promise<number>;
  count(embedModel: string): Promise<number>;
}

export interface KnnParams {
  k: number;
  // 最近邻的相似度至少这么高才归类
  minSim: number;
  // 前 k 个里（相似度 ≥ minSim - 0.05 的）按相似度加权投票，赢家占比至少这么高
  minShare: number;
}

// 阈值按向量模型取（eval:opinion real 扫出来的）：text-embedding-v4 取 0.7，每标签 100 条样本时前两级 87%、近邻准确率 96%；特征哈希只看字面
export function defaultKnnParams(embedModel: string): KnnParams {
  return embedModel.startsWith("hash/") ? { k: 5, minSim: 0.55, minShare: 0.6 } : { k: 5, minSim: 0.7, minShare: 0.6 };
}

export function knnDecide(neighbors: Neighbor[], p: KnnParams): { label: OpinionLabel; sim: number; share: number; nearest: Neighbor } | { label: null; reason: string } {
  const top = neighbors[0];
  if (!top) return { label: null, reason: "没有样本" };
  if (top.sim < p.minSim) return { label: null, reason: `最近邻相似度 ${top.sim.toFixed(2)} < ${p.minSim}` };
  const voters = neighbors.slice(0, p.k).filter((n) => n.sim >= p.minSim - 0.05);
  const votes = new Map<OpinionLabel, number>();
  for (const n of voters) votes.set(n.label, (votes.get(n.label) ?? 0) + n.sim);
  const total = [...votes.values()].reduce((a, b) => a + b, 0);
  const [label, w] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]!;
  const share = w / total;
  if (share < p.minShare) return { label: null, reason: `近邻标签分歧（${label} 占 ${(share * 100).toFixed(0)}%）` };
  return { label, sim: top.sim, share, nearest: top };
}

export class MemorySampleStore implements SampleStore {
  private readonly rows: { sampleId: string; label: OpinionLabel; text: string; embedding: number[]; model: string }[] = [];
  async nearest(vec: number[], embedModel: string, k: number): Promise<Neighbor[]> {
    return this.rows
      .filter((r) => r.model === embedModel)
      .map((r) => ({ sampleId: r.sampleId, label: r.label, text: r.text, sim: cosine(vec, r.embedding) }))
      .sort((a, b) => b.sim - a.sim)
      .slice(0, k);
  }
  async add(samples: Parameters<SampleStore["add"]>[0], embedModel: string): Promise<number> {
    let n = 0;
    for (const s of samples) {
      if (this.rows.some((r) => r.sampleId === s.sampleId && r.model === embedModel)) continue;
      this.rows.push({ ...s, model: embedModel });
      n++;
    }
    return n;
  }
  async count(embedModel: string): Promise<number> {
    return this.rows.filter((r) => r.model === embedModel).length;
  }
}
