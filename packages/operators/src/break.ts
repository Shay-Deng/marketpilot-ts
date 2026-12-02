import type { StageId } from "@marketpilot/contracts";
import { INVARIANT_CHECKS } from "./invariants.js";
import type { Ontology } from "./ontology/schema.js";
import { type ChainSnapshot, STAGE_PRIMARY_DATA } from "./snapshot.js";

// 不变量断点（design.md §排查循环 2；plan.md M2）
// 按 S1→S8 逐条检查不变量：第一个故障断点就是候选根因阶段，不调模型、不花 token。
// 故障断点优先于预期结果：例如 S4"售罄走兜底"是预期结果，但 S5 库存被人改过时要报 S5 故障。
// 没影响到投诉用户的异常（affectsUser: false）不当断点，只放进 otherFindings。

export interface BreakFinding {
  invariantId: string;
  stage: StageId;
  code: string;
  at: string;
  orderId: string | null;
  detail: string;
  refs: string[];
}

export interface ExpectedFinding extends BreakFinding {
  // 本体里的固定客服话术
  explanation: string;
}

export type BreakResult =
  | { kind: "FAULT"; finding: BreakFinding; otherFindings: BreakFinding[]; uncheckedStages: StageId[] }
  | { kind: "EXPECTED"; finding: ExpectedFinding; uncheckedStages: StageId[] }
  | { kind: "NONE"; uncheckedStages: StageId[] };

export function findFirstBreak(snapshot: ChainSnapshot, ontology: Ontology): BreakResult {
  const faults: BreakFinding[] = [];
  // 存在、但没影响到投诉用户的异常：只放进 otherFindings，不能当断点
  const unrelated: BreakFinding[] = [];
  const expected: ExpectedFinding[] = [];
  const uncheckedStages: StageId[] = [];

  for (const stage of ontology.stages) {
    if (snapshot[STAGE_PRIMARY_DATA[stage.id]] === null) uncheckedStages.push(stage.id);

    for (const inv of stage.invariants) {
      const impl = INVARIANT_CHECKS[inv.id]!;
      // 判定需要的数据没查到：这条不变量无法判定，跳过
      if (impl.requires.some((k) => snapshot[k] === null)) continue;

      // 同一条不变量的多次命中按时间排序，最早的在前
      const hits = impl.check(snapshot, ontology.params).sort((a, b) => a.at.localeCompare(b.at));
      for (const h of hits) {
        const base = {
          invariantId: inv.id,
          stage: stage.id,
          at: h.at,
          orderId: h.orderId,
          detail: h.detail,
          refs: h.refs,
        };
        if (h.status === "fault") {
          (h.affectsUser === false ? unrelated : faults).push({ ...base, code: inv.faultCode });
        } else {
          const outcome = inv.expectedOutcomes.find((o) => o.when === h.when);
          // 本体里没配置这种预期结果时，不当作预期结果，也不当作故障
          if (outcome) expected.push({ ...base, code: outcome.code, explanation: outcome.explanation });
        }
      }
    }
  }

  const [first, ...rest] = faults;
  if (first) return { kind: "FAULT", finding: first, otherFindings: [...rest, ...unrelated], uncheckedStages };
  const [firstExpected] = expected;
  if (firstExpected) return { kind: "EXPECTED", finding: firstExpected, uncheckedStages };
  return { kind: "NONE", uncheckedStages };
}
