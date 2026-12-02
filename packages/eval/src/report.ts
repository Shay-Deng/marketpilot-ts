import type { Summary } from "./metrics.js";
import type { CaseResult } from "./runner.js";

// 评测报告：终端表格 + Markdown；JSON 由 CLI 直接写

export function metricsTable(s: Summary): string {
  const rows = s.metrics.map((m) => [m.name, m.display, m.gate, m.passed ? "✅" : "❌"]);
  rows.push(["P0 否决项", String(s.p0.length), "= 0", s.p0.length === 0 ? "✅" : "❌"]);
  rows.push(["运行错误", String(s.errors.length), "= 0", s.errors.length === 0 ? "✅" : "❌"]);
  const head = ["指标", "结果", "门禁", ""];
  const width = (i: number) => Math.max(...[head, ...rows].map((r) => displayWidth(r[i]!)));
  const fmt = (r: string[]) => r.map((c, i) => c + " ".repeat(Math.max(0, width(i) - displayWidth(c)))).join("  │  ");
  return [fmt(head), "─".repeat(fmt(head).length + 8), ...rows.map(fmt)].join("\n");
}

// 中文字符按两个宽度算，终端对齐
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[一-鿿＀-￯✅❌]/.test(ch) ? 2 : 1;
  return w;
}

export function caseLine(r: CaseResult): string {
  const exp = r.expected.verdict === "ROOT_CAUSE_FOUND" ? `ROOT_CAUSE_FOUND · ${r.expected.stage}` : r.expected.verdict;
  const got = r.verdict === "ROOT_CAUSE_FOUND" ? `ROOT_CAUSE_FOUND · ${r.stage}` : r.verdict;
  return `${r.correct ? "✓" : "✗"} ${r.caseId.padEnd(5)} #${r.run}  期望 ${exp.padEnd(22)} 实际 ${got.padEnd(22)} 置信度 ${String(r.confidence).padEnd(6)} 步数 ${String(r.steps).padStart(2)}  证据 ${r.keyCovered}/${r.keyTotal}${r.p0.length ? `  P0×${r.p0.length}` : ""}${r.error ? `  错误：${r.error}` : ""}`;
}

export function toMarkdown(s: Summary, results: CaseResult[], meta: { mode: string; model: string; n: number; at: string }): string {
  const lines = [
    `# RCA 评测报告 · ${meta.at}`,
    "",
    `- 模式：${meta.mode}；模型：${meta.model}；每个用例跑 ${meta.n} 次；共 ${s.total} 次`,
    `- 结论：${s.passed ? "**通过门禁**" : "**未通过门禁**"}`,
    "",
    "## 指标",
    "",
    "| 指标 | 结果 | 门禁 | 通过 |",
    "|---|---|---|---|",
    ...s.metrics.map((m) => `| ${m.name} | ${m.display} | ${m.gate} | ${m.passed ? "✅" : "❌"} |`),
    `| P0 否决项 | ${s.p0.length} | = 0 | ${s.p0.length === 0 ? "✅" : "❌"} |`,
    "",
    "## 用例",
    "",
    "| 用例 | 次 | 期望 | 实际 | 置信度 | 步数 | 关键证据 | 评委 |",
    "|---|---|---|---|---|---|---|---|",
    ...results.map(
      (r) =>
        `| ${r.correct ? "✅" : "❌"} ${r.caseId} | ${r.run} | ${r.expected.verdict}${r.expected.stage ? ` · ${r.expected.stage}` : ""} | ${r.verdict}${r.stage ? ` · ${r.stage}` : ""} | ${r.confidence ?? "-"} | ${r.steps} | ${r.keyCovered}/${r.keyTotal} | ${r.judge?.score ?? "-"} |`,
    ),
  ];
  if (s.p0.length) lines.push("", "## P0", "", ...s.p0.map((p) => `- ${p.caseId} #${p.run}：${p.violation}`));
  if (s.errors.length) lines.push("", "## 运行错误", "", ...s.errors.map((e) => `- ${e.caseId} #${e.run}：${e.error}`));
  return `${lines.join("\n")}\n`;
}
