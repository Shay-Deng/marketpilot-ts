import { STAGE_IDS, StageId } from "@marketpilot/contracts";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { INVARIANT_CHECKS } from "../invariants.js";

// 本体加载器（plan.md §3 #16：加载器和 schema 放在 operators，YAML 实例由 adapter 提供）
// 只接收 YAML 文本，不读文件，保持 operators 没有 IO

export class OntologyError extends Error {
  override name = "OntologyError";
}

const ExpectedOutcome = z.object({
  // 预期结果的触发条件，取值由不变量实现决定（如 BLACKLIST、QUOTA_LOCK）
  when: z.string().min(1),
  code: z.string().min(1),
  // 给客服的固定话术：模型只能选，不能写
  explanation: z.string().min(1),
});

const InvariantDef = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  faultCode: z.string().min(1),
  expectedOutcomes: z.array(ExpectedOutcome).default([]),
});

const StageDef = z.object({
  id: StageId,
  name: z.string().min(1),
  tools: z.array(z.string()).default([]),
  invariants: z.array(InvariantDef).default([]),
});

const OntologyDoc = z.object({
  version: z.literal(1),
  params: z.object({
    awardTaskTimeoutMin: z.number().positive(),
    writebackWindowSec: z.number().min(0),
    holdReviewGraceMin: z.number().min(0),
    // L3 判定：同时段同断点的异常用户数至少多少人
    correlatedUsersMin: z.number().int().min(2).default(3),
  }),
  stages: z.array(StageDef),
});

export type ExpectedOutcome = z.infer<typeof ExpectedOutcome>;
export type InvariantDef = z.infer<typeof InvariantDef>;
export type StageDef = z.infer<typeof StageDef>;
export type OntologyParams = z.infer<typeof OntologyDoc>["params"];

export interface Ontology {
  version: 1;
  params: OntologyParams;
  stages: StageDef[];
  // 不变量 id → 所属阶段
  invariantStage: Map<string, StageId>;
}

export function loadOntology(yamlText: string): Ontology {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (e) {
    throw new OntologyError(`本体 YAML 解析失败：${(e as Error).message}`);
  }
  const parsed = OntologyDoc.safeParse(raw);
  if (!parsed.success) {
    throw new OntologyError(`本体格式不对：${z.prettifyError(parsed.error)}`);
  }
  const doc = parsed.data;

  // 阶段必须恰好是 S1–S8 且按顺序排列，断点算子依赖这个顺序
  const ids = doc.stages.map((s) => s.id);
  if (ids.join(",") !== STAGE_IDS.join(",")) {
    throw new OntologyError(`本体的阶段必须是按顺序排列的 S1–S8，实际为 ${ids.join(",")}`);
  }

  const invariantStage = new Map<string, StageId>();
  for (const stage of doc.stages) {
    for (const inv of stage.invariants) {
      const impl = INVARIANT_CHECKS[inv.id];
      if (!impl) throw new OntologyError(`不变量 ${inv.id} 没有对应的实现`);
      if (impl.stage !== stage.id) {
        throw new OntologyError(`不变量 ${inv.id} 属于 ${impl.stage}，不能放在 ${stage.id}`);
      }
      if (invariantStage.has(inv.id)) throw new OntologyError(`不变量 ${inv.id} 重复定义`);
      for (const o of inv.expectedOutcomes) {
        if (!impl.expectedWhen.includes(o.when)) {
          throw new OntologyError(
            `不变量 ${inv.id} 不支持预期结果 when=${o.when}（支持：${impl.expectedWhen.join("、") || "无"}）`,
          );
        }
      }
      invariantStage.set(inv.id, stage.id);
    }
  }

  return { version: doc.version, params: doc.params, stages: doc.stages, invariantStage };
}
