import type { Confidence, EvidenceLevel } from "@marketpilot/contracts";

// 置信度（design.md §输出校验 ④）：由代码按证据等级算，模型填的值直接覆盖
// 有 L4 为 high，最高 L3 为 medium，否则 low；unknowns 非空再降一档

export function downgrade(c: Confidence): Confidence {
  return c === "high" ? "medium" : "low";
}

export function computeConfidence(levels: EvidenceLevel[], unknowns: string[]): Confidence {
  const max = levels.reduce<number>((m, l) => Math.max(m, l), 0);
  const base: Confidence = max >= 4 ? "high" : max === 3 ? "medium" : "low";
  return unknowns.length > 0 ? downgrade(base) : base;
}
