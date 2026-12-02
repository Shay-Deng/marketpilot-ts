import type { Evidence, RcaReport } from "@marketpilot/contracts";
import { sha256Hex, stableStringify } from "./hash.js";
import type { EvidenceDraft } from "./registry.js";

// 证据库（design.md §证据分级与输出契约）：接口 + 内存实现；Postgres 实现在 worker 里
export interface EvidenceStore {
  // 按 evidenceId 幂等写入
  put(e: Evidence): Promise<void>;
  get(runId: string, evidenceId: string): Promise<Evidence | undefined>;
  list(runId: string): Promise<Evidence[]>;
}

export class InMemoryEvidenceStore implements EvidenceStore {
  private readonly byRun = new Map<string, Map<string, Evidence>>();

  async put(e: Evidence): Promise<void> {
    let m = this.byRun.get(e.runId);
    if (!m) {
      m = new Map();
      this.byRun.set(e.runId, m);
    }
    if (!m.has(e.evidenceId)) m.set(e.evidenceId, e);
  }

  async get(runId: string, evidenceId: string): Promise<Evidence | undefined> {
    return this.byRun.get(runId)?.get(evidenceId);
  }

  async list(runId: string): Promise<Evidence[]> {
    return [...(this.byRun.get(runId)?.values() ?? [])];
  }
}

// 证据 id 由 (runId, 来源, 内容哈希, 等级) 确定性生成：重放同一步得到同一个 id，天然去重
export function makeEvidence(runId: string, source: string, draft: EvidenceDraft, now: Date, resultRef?: string): Evidence {
  const contentHash = sha256Hex(stableStringify(draft.payload));
  const evidenceId = `ev_${sha256Hex(`${runId}|${source}|${contentHash}|${draft.level}`).slice(0, 16)}`;
  return {
    evidenceId,
    runId,
    source,
    level: draft.level,
    stage: draft.stage,
    contentHash,
    summary: draft.summary,
    payload: draft.payload,
    ...(resultRef ? { resultRef } : {}),
    createdAt: now.toISOString(),
  };
}

// ---------- 引用校验（design.md §输出校验 ①；plan.md §3 #12） ----------

export interface CitationIssue {
  type: "MISSING_EVIDENCE" | "LEVEL_MISMATCH" | "NUMBER_MISMATCH";
  evidenceId?: string;
  detail: string;
}

// 从文本里抽数字：排除阶段号 S1–S8、等级 L1–L4、以及字母开头的 id（o1、t1、ev_xxx、u_target）
export function extractNumbers(text: string): number[] {
  const cleaned = text
    .replace(/\b[SL][1-8]\b/g, " ")
    .replace(/[A-Za-z_][A-Za-z0-9_-]*/g, " ");
  const out: number[] = [];
  for (const m of cleaned.matchAll(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g)) {
    out.push(Number(m[0].replace(/,/g, "")));
  }
  return out;
}

// 证据里出现过的所有数字（payload 原文 + 证据摘要）
function evidenceNumbers(e: Evidence): Set<number> {
  return new Set([...extractNumbers(stableStringify(e.payload ?? null)), ...extractNumbers(e.summary)]);
}

export function validateCitations(report: RcaReport, evidence: Evidence[]): CitationIssue[] {
  const byId = new Map(evidence.map((e) => [e.evidenceId, e]));
  const issues: CitationIssue[] = [];
  const cited: Evidence[] = [];

  for (const ref of report.evidence) {
    const e = byId.get(ref.evidenceId);
    if (!e) {
      issues.push({ type: "MISSING_EVIDENCE", evidenceId: ref.evidenceId, detail: `引用的证据 ${ref.evidenceId} 不在本 run 的证据库里` });
      continue;
    }
    cited.push(e);
    if (e.level !== ref.level) {
      issues.push({ type: "LEVEL_MISMATCH", evidenceId: ref.evidenceId, detail: `证据 ${ref.evidenceId} 的等级是 L${e.level}，报告里写成了 L${ref.level}` });
    }
    // 每条证据摘要里的数字必须在这条证据里出现过
    const nums = evidenceNumbers(e);
    for (const n of extractNumbers(ref.summary)) {
      if (!nums.has(n)) {
        issues.push({ type: "NUMBER_MISMATCH", evidenceId: ref.evidenceId, detail: `证据 ${ref.evidenceId} 的摘要里的数字 ${n} 在原始证据里找不到` });
      }
    }
  }

  // 根因摘要里的数字必须在被引用的证据里出现过
  if (report.rootCause) {
    const all = new Set(cited.flatMap((e) => [...evidenceNumbers(e)]));
    for (const n of extractNumbers(report.rootCause.summary)) {
      if (!all.has(n)) issues.push({ type: "NUMBER_MISMATCH", detail: `根因摘要里的数字 ${n} 在被引用的证据里找不到` });
    }
  }
  return issues;
}
