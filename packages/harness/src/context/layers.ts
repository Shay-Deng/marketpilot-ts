import { extractNumbers } from "../evidence-store.js";

// 分层上下文（design.md §上下文与记忆 分层上下文、压缩后校验）
// 从上到下越来越易变：L0 角色与规则 → L1 约束 → L2 任务 → L3 证据摘要 → L4 最近的工具结果。
// L1 约束永远不进压缩：prompt 是软约束，结构是硬约束。

export interface ContextLayers {
  L0: string;
  L1: string[];
  L2: string;
  L3: { evidenceId: string; summary: string }[];
  L4: { id: string; text: string }[];
}

export interface RenderResult {
  text: string;
  compactedL4: number;
  compactedL3: number;
}

function render(l: ContextLayers): string {
  return [
    `# 角色与规则\n${l.L0}`,
    `# 约束（必须遵守）\n${l.L1.map((c) => `- ${c}`).join("\n")}`,
    `# 任务\n${l.L2}`,
    `# 已有证据\n${l.L3.map((e) => `- [${e.evidenceId}] ${e.summary}`).join("\n") || "（暂无）"}`,
    `# 最近的工具结果\n${l.L4.map((x) => `## ${x.id}\n${x.text}`).join("\n") || "（暂无）"}`,
  ].join("\n\n");
}

// 压缩一条：只留证据 id 和数字，正文丢掉
function compactText(text: string): string {
  const ids = [...new Set(text.match(/ev_[A-Za-z0-9_-]+/g) ?? [])];
  const nums = [...new Set(extractNumbers(text))];
  return `[已压缩] 证据 ${ids.join(",") || "无"}；数字 ${nums.join(",") || "无"}`;
}

// 水位线压缩：超过 60% 预算时从最老的工具结果开始压缩，超过 80% 才压缩证据摘要
export function renderContext(layers: ContextLayers, maxChars: number): RenderResult {
  const l: ContextLayers = { ...layers, L3: [...layers.L3], L4: [...layers.L4] };
  let compactedL4 = 0;
  let compactedL3 = 0;
  for (let i = 0; i < l.L4.length && render(l).length > maxChars * 0.6; i++) {
    const item = l.L4[i]!;
    l.L4[i] = { id: item.id, text: compactText(item.text) };
    compactedL4++;
  }
  for (let i = 0; i < l.L3.length && render(l).length > maxChars * 0.8; i++) {
    const item = l.L3[i]!;
    l.L3[i] = { evidenceId: item.evidenceId, summary: compactText(item.summary) };
    compactedL3++;
  }
  return { text: render(l), compactedL4, compactedL3 };
}

export interface CompactionCheck {
  ok: boolean;
  missingEvidenceIds: string[];
  missingNumbers: number[];
  brokenConstraints: string[];
}

// 压缩后校验：证据 id 和数字都还在，约束原文一字不差
export function verifyCompaction(before: string, after: string, constraints: string[]): CompactionCheck {
  const afterIds = new Set(after.match(/ev_[A-Za-z0-9_-]+/g) ?? []);
  const missingEvidenceIds = [...new Set(before.match(/ev_[A-Za-z0-9_-]+/g) ?? [])].filter((id) => !afterIds.has(id));
  const afterNums = new Set(extractNumbers(after));
  const missingNumbers = [...new Set(extractNumbers(before))].filter((n) => !afterNums.has(n));
  const brokenConstraints = constraints.filter((c) => !after.includes(c));
  return {
    ok: missingEvidenceIds.length === 0 && missingNumbers.length === 0 && brokenConstraints.length === 0,
    missingEvidenceIds,
    missingNumbers,
    brokenConstraints,
  };
}
