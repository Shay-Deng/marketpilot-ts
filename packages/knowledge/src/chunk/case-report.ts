import type { RcaReport } from "@marketpilot/contracts";
import type { ChunkDraft } from "../types.js";

// 历史结案报告（design.md §知识源与切分：一案一段）：只收员工在排查台确认过的报告
export interface ConfirmedCase {
  runId: string;
  claim: string;
  report: RcaReport;
  confirmedBy: string;
  note?: string;
}

export function caseReportChunk(c: ConfirmedCase): ChunkDraft {
  const r = c.report;
  const code = r.rootCause?.code ?? r.expectedCode ?? null;
  const stage = r.rootCause?.stage ?? null;
  const head = r.verdict === "ROOT_CAUSE_FOUND" ? `根因 ${stage}/${code}` : r.verdict === "NO_ISSUE" ? `没有故障${code ? `（${code}）` : ""}` : "未能定论";
  const lines = [
    `用户反馈：${c.claim}`,
    `结论：${head}，置信度 ${r.confidence}。`,
    r.rootCause ? `根因说明：${r.rootCause.summary}` : r.explanation ? `说明：${r.explanation}` : "",
    r.actions.length ? `处置：${r.actions.map((a) => a.description ?? a.type).join("；")}` : "",
    r.unknowns.length ? `未查清：${r.unknowns.join("；")}` : "",
    c.note ? `员工备注：${c.note}` : "",
  ].filter(Boolean);
  return {
    source: "CASE_REPORT",
    anchor: `case:${c.runId}`,
    title: `结案 ${c.runId}：${head}`,
    content: lines.join("\n"),
    visibility: "STAFF",
    exactKeys: [...(code ? [code] : []), ...(stage ? [stage] : [])],
    meta: { runId: c.runId, verdict: r.verdict, ...(stage ? { stage } : {}), ...(code ? { code } : {}), confirmedBy: c.confirmedBy },
  };
}
