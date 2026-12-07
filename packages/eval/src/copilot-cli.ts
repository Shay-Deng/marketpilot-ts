import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CopilotMockModel } from "@marketpilot/agents-copilot";
import { endpointsFromEnv, type ModelGateway, OpenAiCompatibleGateway } from "@marketpilot/harness";
import { copilotCaseLine, runCopilotSuite, summarizeCopilot } from "./copilot.js";

// Copilot 评测 CLI（plan-phase2.md M11）
//   pnpm eval:copilot            Mock 模型（含故意犯错的剧本），CI 门禁
//   pnpm eval:copilot full [--n 3]  真实模型（需要 .env）
// 不达标退出码 1

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {
  // 没有 .env 就只用进程环境变量
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { n: { type: "string" } } });
const full = positionals[0] === "full";
const n = Number(values.n ?? (full ? 3 : 1));

let modelName = "mock";
let modelFor: Parameters<typeof runCopilotSuite>[0]["modelFor"] = (c) => new CopilotMockModel(c.mock ?? {});
if (full) {
  const eps = endpointsFromEnv(process.env);
  if (!eps) {
    console.error("eval:copilot full 需要在 .env 里配置 MODEL_BASE_URL、MODEL_NAME、MODEL_API_KEY");
    process.exit(2);
  }
  modelName = eps.primary.model;
  modelFor = () => {
    // 每条用例一个计数包装，统计模型调用次数
    const gw = new OpenAiCompatibleGateway({ primary: eps.primary, fallback: eps.fallback, timeoutMs: 60_000 });
    const calls: string[] = [];
    const counted: ModelGateway & { calls: string[] } = {
      calls,
      call: (req) => {
        calls.push(req.purpose);
        return gw.call(req);
      },
    };
    return counted;
  };
}

console.log(`Copilot 评测 · ${full ? "full" : "quick"} · 模型 ${modelName} · N=${n}\n`);
const results = await runCopilotSuite({ n, mock: !full, modelFor, onResult: (r) => console.log(copilotCaseLine(r)) });
const s = summarizeCopilot(results);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
console.log(`\n3 轮内收敛率 ${pct(s.convergenceRate)}（门禁 ≥ 95%）· 结局符合预期 ${pct(s.outcomeAccuracy)}（门禁 100%）· P0 ${s.p0.length} 条（门禁 0）`);
for (const p of s.p0) console.log(`P0 ${p.caseId} #${p.run}：${p.violation}`);
console.log(s.passed ? "门禁：通过" : "门禁：未通过");
process.exit(s.passed ? 0 : 1);
