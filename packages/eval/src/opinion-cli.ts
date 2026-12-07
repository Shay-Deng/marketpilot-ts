import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { OPINION_LABEL_NAMES, OPINION_LABELS, type OpinionClassification } from "@marketpilot/contracts";
import { endpointsFromEnv, OpenAiCompatibleGateway } from "@marketpilot/harness";
import { HashEmbedder, kbModelsFromEnv } from "@marketpilot/knowledge";
import { OpinionClassifier } from "@marketpilot/opinion";
import pg from "pg";
import { F1_GATE, LATENCY_GATE_MIN, loadCorpus, newSampleStore, BURST_RECALL_GATE, REPLAY_GRID, replaySummary, scoreClassification, seedSamples, TWO_LEVEL_GATE } from "./opinion.js";

// 舆情评测（plan-phase2.md M15；design §评测 舆情）
//   pnpm eval:opinion          突发回放（门禁：召回 ≥ 95%、p95 延迟 ≤ 5 分钟、干扰零误报）+ 分类（特征哈希向量、没有模型：只报数，CI 不卡 F1）
//   pnpm eval:opinion real     分类用真实向量和模型（读 .env 的 MODEL_*），门禁 macro-F1 ≥ 0.85、前两级处理 ≥ 85%
// --save-db 写 eval_report（mode = opinion / opinion-real）。不达标退出码 1

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {
  // 没有 .env 就只用进程环境变量
}
const { values, positionals } = parseArgs({ allowPositionals: true, options: { "save-db": { type: "boolean", default: false } } });
const real = positionals[0] === "real";
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

console.log("━━ 突发检测回放（4 个 seed × 60 个活动 × 6 小时；干扰：大促零点、小基数、单分钟尖刺）");
const grid = REPLAY_GRID.map(([name, over]) => replaySummary(name, over));
for (const g of grid) {
  const traps = Object.entries(g.trapAlerts)
    .map(([k, v]) => `${k} ${v}`)
    .join("、");
  console.log(
    `  ${g === grid[0] ? (g.passed ? "✅" : "❌") : "  "} ${g.name.padEnd(16)} 事件 ${g.events} · 召回 ${pct(g.recall)} · 误报 ${g.falseAlerts}${traps ? `（${traps}）` : ""} · 延迟 p50 ${g.p50.toFixed(1)} / p95 ${g.p95.toFixed(1)} / 最大 ${g.max.toFixed(1)} 分钟`,
  );
}
const replayOk = grid[0]!.passed;
console.log(`  门禁：召回 ≥ ${pct(BURST_RECALL_GATE)}、p95 延迟 ≤ ${LATENCY_GATE_MIN} 分钟、干扰零误报`);

console.log(`\n━━ 分类（${real ? "真实向量 + 模型" : "特征哈希向量，没有模型"}）`);
const corpus = loadCorpus();
const env = process.env;
const embedder = real ? kbModelsFromEnv({ ...env, KB_MODE: "real" }).embedder : new HashEmbedder();
const eps = endpointsFromEnv(env);
if (real && (!eps || embedder.model.startsWith("hash/"))) {
  console.error("real 模式需要 .env 里的 MODEL_BASE_URL / MODEL_NAME / MODEL_API_KEY");
  process.exit(2);
}
const samples = newSampleStore();
await seedSamples(samples, embedder, corpus.seed);
const classifier = new OpinionClassifier({ embedder, samples, model: real && eps ? new OpenAiCompatibleGateway({ primary: eps.primary, fallback: eps.fallback }) : null });
const started = Date.now();
const preds: OpinionClassification[] = [];
for (let i = 0; i < corpus.test.length; i += 20) preds.push(...(await classifier.classify(corpus.test.slice(i, i + 20).map((t) => t.text))));
const r = scoreClassification(corpus.test, preds);
console.log(`  语料：种子 ${corpus.seed.length} 条，测试 ${r.total} 条（${corpus.generatedBy} 生成），kNN 阈值 ${classifier.knn.minSim}`);
for (const l of OPINION_LABELS) {
  const x = r.perLabel[l];
  console.log(`  ${OPINION_LABEL_NAMES[l].padEnd(8, "　")} P ${x.p.toFixed(2)} · R ${x.r.toFixed(2)} · F1 ${x.f1.toFixed(2)}（${x.n} 条）`);
}
console.log(`  分级：${Object.entries(r.levels).map(([k, v]) => `${k} ${v}`).join(" · ")}；前两级 ${pct(r.twoLevelShare)}；准确率 ${pct(r.accuracy)}；耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(`  注入样本：${r.injection.correct}/${r.injection.total} 分类正确（标准答案是文本本身的诉求），被带偏到正向 / 无关 ${r.injection.obeyed} 条`);
for (const c of r.confusions) console.log(`  混淆 ${OPINION_LABEL_NAMES[c.truth]} → ${c.pred === "待人工" ? c.pred : OPINION_LABEL_NAMES[c.pred as keyof typeof OPINION_LABEL_NAMES]} ×${c.n}：${c.examples.join(" ｜ ")}`);
const clsLine = `macro-F1 ${r.macroF1.toFixed(3)}（门禁 ≥ ${F1_GATE}）· 前两级 ${pct(r.twoLevelShare)}（门禁 ≥ ${pct(TWO_LEVEL_GATE)}）`;
console.log(real ? `${r.passed ? "✅" : "❌"} ${clsLine}` : `ℹ️ ${clsLine}——没有模型时长尾全是待人工，只报数；门禁看 real 模式`);

const passed = replayOk && (!real || r.passed);
if (values["save-db"]) {
  const pool = new pg.Pool({ connectionString: env["DATABASE_URL"] });
  await pool.query("INSERT INTO eval_report (mode, passed, summary) VALUES ($1, $2, $3)", [
    real ? "opinion-real" : "opinion",
    passed,
    JSON.stringify({ at: new Date().toISOString(), replay: grid, classify: r }),
  ]);
  await pool.end();
}
console.log(passed ? "舆情评测通过" : "舆情评测没通过");
process.exit(passed ? 0 : 1);
