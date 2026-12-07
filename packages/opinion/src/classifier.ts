import type { OpinionClassification } from "@marketpilot/contracts";
import type { ModelGateway } from "@marketpilot/harness";
import type { Embedder } from "@marketpilot/knowledge";
import { defaultKnnParams, type KnnParams, knnDecide, type SampleStore } from "./knn.js";
import { llmClassify } from "./llm.js";
import { isSuspicious, ruleClassify } from "./rules.js";

// 三级分类器（design §分类：三级分类器，贵的只处理长尾）：规则 → 向量近邻 → 大模型
// 任何一级出错都只往下一级退；模型不可用时长尾归待人工，计数和告警照常

export interface ClassifierDeps {
  embedder: Embedder;
  samples: SampleStore;
  // 没配模型时为 null：长尾直接待人工
  model: ModelGateway | null;
  knn?: KnnParams;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class OpinionClassifier {
  private readonly d: ClassifierDeps;
  readonly knn: KnnParams;
  constructor(d: ClassifierDeps) {
    this.d = d;
    this.knn = d.knn ?? defaultKnnParams(d.embedder.model);
  }

  async classify(texts: string[], signal?: AbortSignal): Promise<OpinionClassification[]> {
    const out = new Array<OpinionClassification | undefined>(texts.length);
    const suspicious = texts.map(isSuspicious);
    const rest: number[] = [];
    texts.forEach((t, i) => {
      const r = ruleClassify(t);
      if (r.label) out[i] = { label: r.label, level: "RULE", confidence: 1, detail: `规则：${r.rule}`, suspicious: suspicious[i]! };
      else rest.push(i);
    });

    // 第 2 级：一批文本一次向量调用
    let tail = rest;
    if (rest.length) {
      try {
        const vecs = await this.d.embedder.embed(
          rest.map((i) => texts[i]!),
          signal,
        );
        tail = [];
        for (let j = 0; j < rest.length; j++) {
          const i = rest[j]!;
          const nn = await this.d.samples.nearest(vecs[j]!, this.d.embedder.model, this.knn.k);
          const k = knnDecide(nn, this.knn);
          if (k.label) out[i] = { label: k.label, level: "KNN", confidence: Number(k.sim.toFixed(3)), detail: `近邻「${k.nearest.text.slice(0, 40)}」相似度 ${k.sim.toFixed(2)}，同标签占 ${(k.share * 100).toFixed(0)}%`, suspicious: suspicious[i]! };
          else tail.push(i);
        }
      } catch (err) {
        this.d.log?.("向量近邻失败，长尾直接给模型", { err: String(err) });
      }
    }

    // 第 3 级
    if (tail.length) {
      let res: Awaited<ReturnType<typeof llmClassify>> | null = null;
      if (this.d.model) {
        try {
          res = await llmClassify(
            this.d.model,
            tail.map((i) => texts[i]!),
            signal,
          );
        } catch (err) {
          this.d.log?.("模型分类失败，归待人工", { err: String(err) });
        }
      }
      tail.forEach((i, j) => {
        const r = res?.[j];
        out[i] = r?.label
          ? { label: r.label, level: "LLM", confidence: r.confidence, detail: `模型：${r.reason}`.slice(0, 300), suspicious: suspicious[i]! }
          : { label: null, level: "NONE", confidence: r?.confidence ?? 0, detail: (r?.reason ?? (this.d.model ? "模型不可用" : "没有配置模型")).slice(0, 300), suspicious: suspicious[i]! };
      });
    }
    return out as OpinionClassification[];
  }
}
