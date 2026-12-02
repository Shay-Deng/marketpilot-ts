import type { BreakResult } from "@marketpilot/operators";
import type { EvidenceRef, Extracted } from "./state.js";

// 给模型网关的结构化状态视图：真实模型看渲染后的文本，Mock 模型按这里的结构出剧本

export interface ExtractView {
  ticketText: string;
}

export interface DecideView {
  extracted: Extracted;
  breakResult: BreakResult | null;
  evidence: EvidenceRef[];
  // 已经调用过的取证工具（不含基础取证）
  collectedTools: string[];
  rounds: number;
}

export interface ReportView {
  breakResult: BreakResult | null;
  evidence: EvidenceRef[];
  // 上一次出报告被校验拦下的原因
  validationIssues: string[];
}
