import { STAGE_NAMES } from "@marketpilot/contracts";
import type { Ontology } from "@marketpilot/operators";
import type { ChunkDraft } from "../types.js";

// 错误码 / 故障码（design.md §知识源与切分：一个码一段，码本身走精确匹配）
// 来源是链路本体：每个不变量的故障码、每个预期结果码；处置建议由调用方按故障码给（RCA 的处置表）
export function ontologyCodeChunks(o: Ontology, actions: (code: string) => string[] = () => []): ChunkDraft[] {
  const out: ChunkDraft[] = [];
  for (const st of o.stages) {
    for (const inv of st.invariants) {
      const acts = actions(inv.faultCode);
      out.push({
        source: "ERROR_CODE",
        anchor: `code:${inv.faultCode}`,
        title: `故障码 ${inv.faultCode}（${st.id} ${st.name}）`,
        content:
          `故障码 ${inv.faultCode} 属于阶段 ${st.id} ${st.name}：不变量「${inv.description}」不成立时报这个码（不变量 ${inv.id}）。` +
          `排查这个阶段用的工具：${st.tools.join("、") || "无"}。` +
          (acts.length ? `处置建议：${acts.join("；")}。` : ""),
        visibility: "STAFF",
        exactKeys: [inv.faultCode, st.id],
        meta: { stage: st.id, kind: "FAULT", invariant: inv.id },
      });
      for (const e of inv.expectedOutcomes) {
        out.push({
          source: "ERROR_CODE",
          anchor: `code:${e.code}`,
          title: `预期结果码 ${e.code}（${st.id} ${STAGE_NAMES[st.id]}）`,
          content: `预期结果码 ${e.code} 属于阶段 ${st.id} ${st.name}，触发条件 ${e.when}，不是系统故障。客服口径：${e.explanation}`,
          visibility: "STAFF",
          exactKeys: [e.code, st.id],
          meta: { stage: st.id, kind: "EXPECTED", when: e.when },
        });
      }
    }
  }
  return out;
}
