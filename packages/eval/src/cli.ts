import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { endpointsFromEnv, OpenAiCompatibleGateway } from "@marketpilot/harness";
import { SCENARIO_IDS, type ScenarioId } from "@marketpilot/simulator";
import pg from "pg";
import { MockJudge, ModelJudge } from "./judge.js";
import { summarize } from "./metrics.js";
import { caseLine, metricsTable, toMarkdown } from "./report.js";
import { mockModelFor, runSuite } from "./runner.js";

// 评测 CLI（plan.md M6）
//   pnpm eval:quick [--force-fail=F3]      Mock 模型，N=1，CI 门禁
//   pnpm eval:full [--n 5]                真实模型（需要 .env），生成 reports/eval-<时间>.{json,md}
// 公共参数：--seed 42 --users 200 --save-db（写 eval_report 表，供 GET /eval/latest）
// 不达标退出码 1

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");

try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {
  // 没有 .env 就只用进程环境变量
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    n: { type: "string" },
    seed: { type: "string", default: "42" },
    users: { type: "string", default: "200" },
    "force-fail": { type: "string", default: "" },
    "save-db": { type: "boolean", default: false },
    "no-report": { type: "boolean", default: false },
    concurrency: { type: "string" },
  },
});

const mode = positionals[0] === "full" ? "full" : "quick";
const n = Number(values.n ?? (mode === "full" ? 5 : 1));
const forceFail = (values["force-fail"] ?? "")
  .split(",")
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean) as ScenarioId[];
for (const f of forceFail) {
  if (!SCENARIO_IDS.includes(f)) {
    console.error(`--force-fail 只能是 ${SCENARIO_IDS.join(",")}`);
    process.exit(2);
  }
}

let modelName = "mock";
let modelFor = mockModelFor(forceFail);
let judge = new MockJudge() as MockJudge | ModelJudge;
if (mode === "full") {
  const eps = endpointsFromEnv(process.env);
  if (!eps) {
    console.error("eval:full 需要在 .env 里配置 MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY");
    process.exit(2);
  }
  const gw = new OpenAiCompatibleGateway({ primary: eps.primary, fallback: eps.fallback, timeoutMs: 60_000 });
  modelName = eps.primary.model;
  modelFor = () => gw;
  judge = new ModelJudge(gw);
}

console.log(`RCA 评测 · ${mode} · 模型 ${modelName} · N=${n}${forceFail.length ? ` · force-fail=${forceFail.join(",")}` : ""}\n`);
const results = await runSuite({
  n,
  seed: Number(values.seed),
  users: Number(values.users),
  modelFor,
  judge,
  concurrency: Number(values.concurrency ?? (mode === "full" ? 3 : 8)),
  onResult: (r) => console.log(caseLine(r)),
});
const summary = summarize(results);
console.log(`\n${metricsTable(summary)}\n`);
for (const p of summary.p0) console.log(`P0 ${p.caseId} #${p.run}：${p.violation}`);
console.log(summary.passed ? "门禁：通过" : "门禁：未通过");

const at = new Date().toISOString();
if (mode === "full" && !values["no-report"]) {
  const dir = join(ROOT, "reports");
  mkdirSync(dir, { recursive: true });
  const stamp = at.replace(/[:.]/g, "-");
  const slim = results.map(({ report, ...r }) => ({ ...r, report }));
  writeFileSync(join(dir, `eval-${stamp}.json`), JSON.stringify({ at, mode, model: modelName, n, summary, results: slim }, null, 2));
  writeFileSync(join(dir, `eval-${stamp}.md`), toMarkdown(summary, results, { mode, model: modelName, n, at }));
  console.log(`报告：reports/eval-${stamp}.{json,md}`);
}

if (values["save-db"] && process.env["DATABASE_URL"]) {
  const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"], max: 1 });
  const cases = results.map((r) => ({ caseId: r.caseId, run: r.run, expected: r.expected, verdict: r.verdict, stage: r.stage, correct: r.correct, steps: r.steps, confidence: r.confidence }));
  await pool.query("INSERT INTO eval_report (mode, passed, summary) VALUES ($1, $2, $3)", [
    `${mode}${forceFail.length ? `:force-fail=${forceFail.join(",")}` : ""}`,
    summary.passed,
    JSON.stringify({ at, model: modelName, n, ...summary, cases }),
  ]);
  await pool.end();
  console.log("已写入 eval_report");
}

process.exit(summary.passed ? 0 : 1);
