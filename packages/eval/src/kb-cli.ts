import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { FaqMockModel, runFaq } from "@marketpilot/rules-qa";
import { suggestedActions } from "@marketpilot/agents-rca";
import { FaqReport, type KnowledgePort, type KnowledgeVisibility, type SearchKnowledgeInput, SearchKnowledgeResult } from "@marketpilot/contracts";
import { createKnowledgeTool, endpointsFromEnv, InMemoryEvidenceStore, InMemoryResultStore, OpenAiCompatibleGateway, ToolRegistry } from "@marketpilot/harness";
import { loadOntology } from "@marketpilot/operators";
import pg from "pg";
import {
  buildFixtureKb,
  type FaithJudge,
  type FaithResult,
  FIXTURE_CASES,
  type KbCase,
  type KbCaseResult,
  LIVE_CASES,
  MockFaithJudge,
  ModelFaithJudge,
  RECALL_GATE,
  runKbCase,
  summarizeKb,
} from "./kb.js";

// 知识检索评测（plan-phase2.md M14；design.md §召回评测）
//   pnpm eval:kb                                   fixture：内存库 + Mock 向量 / 精排 / 评委，CI 门禁
//   pnpm eval:kb live <gateway 地址> [员工码]        本机编排上的真实数据：百炼向量 + 精排，忠实度用真实模型评委（读 .env 的 MODEL_*）
// 门禁：Recall@5 ≥ 0.9；规则答疑的答复忠实率 ≥ 0.8。--save-db 把结果写进 eval_report（mode = kb / kb-live）
// 不达标退出码 1

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {
  // 没有 .env 就只用进程环境变量
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { "save-db": { type: "boolean", default: false } } });
const live = positionals[0] === "live";
const FAITH_GATE = 0.8;

// 规则答疑的问题（活动 100301）
const FAQ_QUESTIONS = [
  "大奖要抽几次才能抽中？",
  "抽不中的时候保底给什么？",
  "抽中的奖品发完了怎么办？",
  "这个活动什么时候结束？",
  "积分怎么换抽奖次数？",
  "抽中了台灯为什么显示发放中？",
];

interface FaqCaseResult {
  question: string;
  mode: string;
  answer: string;
  citations: string[];
  faith: FaithResult | null;
}

const ok = (m: string) => console.log(`✅ ${m}`);
const bad = (m: string) => console.log(`❌ ${m}`);

function printRecall(cases: KbCase[], results: KbCaseResult[]) {
  for (const r of results) {
    const c = cases.find((x) => x.id === r.id)!;
    const line = `${r.id}「${r.query}」→ ${r.ranked.slice(0, 5).join(", ") || "（无）"}${r.degraded.length ? `（降级 ${r.degraded.join("、")}）` : ""}`;
    if (r.recall < 1) bad(`${line}；期望 ${c.expect.join(", ")}`);
    else console.log(`  ${r.rr === 1 ? "①" : `#${Math.round(1 / r.rr)}`} ${line}`);
  }
}

// ---------------- 两种模式下的检索端口和答疑 ----------------

class GatewayClient {
  private cookie = "";
  private readonly base: string;
  constructor(base: string) {
    this.base = base;
  }
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.base + path, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(120_000),
    });
    const sc = res.headers.get("set-cookie");
    if (sc) this.cookie = sc.split(";")[0]!;
    const j = (await res.json().catch(() => ({}))) as T & { message?: string };
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${j.message ?? ""}`);
    return j;
  }
}

async function main(): Promise<boolean> {
  let port: KnowledgePort;
  let cases: KbCase[];
  let judge: FaithJudge;
  let faq: (q: string) => Promise<{ report: FaqReport; clauses: Map<string, string> } | null>;

  if (!live) {
    const ontology = loadOntology(readFileSync(join(ROOT, "packages/operators/src/ontology/chain.yaml"), "utf8"));
    port = await buildFixtureKb(ontology, suggestedActions);
    cases = FIXTURE_CASES;
    judge = new MockFaithJudge();
    faq = async (question) => {
      const evidence = new InMemoryEvidenceStore();
      const registry = new ToolRegistry().register(createKnowledgeTool(port, "PUBLIC"));
      const report = await runFaq({ registry, model: new FaqMockModel(), evidence, results: new InMemoryResultStore() }, { runId: `faq-eval-${question.length}`, question, activityId: "100301" });
      const ev = (await evidence.list(`faq-eval-${question.length}`))[0];
      const hits = SearchKnowledgeResult.safeParse(ev?.payload);
      return { report, clauses: new Map((hits.success ? hits.data.hits : []).map((h) => [h.chunkId, h.content])) };
    };
    console.log("━━ 知识检索评测（fixture：内存库、Mock 向量 / 精排 / 评委）");
  } else {
    const base = (positionals[1] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
    const code = positionals[2] ?? "";
    const gw = new GatewayClient(base);
    if (code) await gw.call("POST", "/auth/login", { code });
    const status = await gw.call<{ enabled: boolean; mode?: string; embedModel?: string; sources?: Record<string, { chunks: number }> }>("GET", "/kb/status");
    if (!status.enabled) throw new Error("gateway 没有启用知识库");
    console.log(`━━ 知识检索评测（live：${base}，${status.mode === "real" ? "真实模型" : "Mock"} · 向量 ${status.embedModel}）`);
    console.log(`  段落：${Object.entries(status.sources ?? {}).map(([k, v]) => `${k} ${v.chunks}`).join(" · ")}`);
    const have = (s: string) => (status.sources?.[s]?.chunks ?? 0) > 0;
    cases = LIVE_CASES.filter((c) => !c.needs || have(c.needs));
    const skipped = LIVE_CASES.length - cases.length;
    if (skipped) console.log(`  ⚠️ 没有代码摘要（只在私有服务器上跑 kb-ingest-code），跳过 ${skipped} 条代码相关用例`);
    port = {
      search: (input: SearchKnowledgeInput, _scope: KnowledgeVisibility) => {
        const q = new URLSearchParams({ q: input.query, topK: String(input.topK ?? 5) });
        if (input.activityId) q.set("activityId", input.activityId);
        if (input.at) q.set("at", input.at);
        if (input.sources?.length === 1) q.set("source", input.sources[0]!);
        return gw.call("GET", `/kb/search?${q.toString()}`);
      },
    };
    // 员工接口只有 STAFF 范围；PUBLIC 用例都限定了活动规则，结果一样
    for (const c of cases) if (c.scope === "PUBLIC") c.sources = ["ACTIVITY_RULE"];
    const eps = endpointsFromEnv(process.env);
    judge = eps ? new ModelFaithJudge(new OpenAiCompatibleGateway({ primary: eps.primary, fallback: eps.fallback })) : new MockFaithJudge();
    if (!eps) console.log("  ⚠️ .env 没有配 MODEL_*，忠实度用 Mock 评委");
    const userId = `kbeval_${Date.now().toString(36)}`;
    faq = async (question) => {
      const f = await gw.call<{ feedbackId: string; kind: string }>("POST", "/raffle/feedback", { userId, activityId: "100301", content: question, category: "RULES" });
      const started = Date.now();
      // 反馈先落成工单，分诊成规则看不懂后才有答疑 run
      let runId: string | null = null;
      for (;;) {
        if (!runId) {
          const t = await gw.call<{ runId: string | null; label: string | null }>("GET", `/tickets/${f.feedbackId}`);
          if (t.label && t.label !== "RULES_CONFUSED") return null;
          runId = t.runId;
          if (!runId) {
            if (Date.now() - started > 90_000) throw new Error(`答疑 ${f.feedbackId} 90 秒没分诊`);
            await new Promise((r) => setTimeout(r, 1000));
            continue;
          }
        }
        const run = await gw.call<{ status: string; report: unknown }>("GET", `/runs/${runId}`);
        if (["DONE", "FAILED", "CANCELLED"].includes(run.status)) {
          const report = FaqReport.safeParse(run.report);
          if (!report.success) return null;
          const evs = await gw.call<{ source: string; payload: unknown }[]>("GET", `/runs/${runId}/evidence`);
          const hits = evs.flatMap((e) => {
            const p = SearchKnowledgeResult.safeParse(e.payload);
            return p.success ? p.data.hits : [];
          });
          return { report: report.data, clauses: new Map(hits.map((h) => [h.chunkId, h.content])) };
        }
        if (Date.now() - started > 90_000) throw new Error(`答疑 ${f.feedbackId} 90 秒没结束`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
  }

  // ① 召回
  const results: KbCaseResult[] = [];
  for (const c of cases) results.push(await runKbCase(port, c));
  printRecall(cases, results);
  const s = summarizeKb(cases, results);
  (s.passed ? ok : bad)(`Recall@5 ${s.recallAt5}（门禁 ≥ ${RECALL_GATE}）· MRR ${s.mrr} · ${s.cases} 条用例`);

  // ② 规则答疑：引用校验 + 忠实度
  const faqResults: FaqCaseResult[] = [];
  for (const q of FAQ_QUESTIONS) {
    const r = await faq(q);
    if (!r) {
      bad(`答疑「${q}」没有报告`);
      faqResults.push({ question: q, mode: "NONE", answer: "", citations: [], faith: null });
      continue;
    }
    const cited = r.report.citations.map((c) => r.clauses.get(c.chunkId) ?? "");
    const faith = r.report.mode === "NO_MATCH" ? null : await judge.judge({ question: q, clauses: cited, answer: r.report.answer });
    faqResults.push({ question: q, mode: r.report.mode, answer: r.report.answer, citations: r.report.citations.map((c) => c.anchor), faith });
    const line = `答疑「${q}」[${r.report.mode}] ${r.report.answer.slice(0, 80)}${r.report.answer.length > 80 ? "…" : ""} · 依据 ${r.report.citations.map((c) => c.anchor).join(", ") || "无"}`;
    if (faith?.faithful) console.log(`  ✓ ${line} · 忠实 ${faith.score}/5`);
    else bad(`${line} · ${faith ? `不忠实 ${faith.score}/5：${faith.notes}` : "没有答复"}`);
  }
  const judged = faqResults.filter((r) => r.faith);
  const faithRate = judged.length ? judged.filter((r) => r.faith!.faithful).length / judged.length : 0;
  const modelRate = faqResults.filter((r) => r.mode === "MODEL").length / faqResults.length;
  const faithOk = faithRate >= FAITH_GATE;
  (faithOk ? ok : bad)(`答疑忠实率 ${faithRate.toFixed(2)}（门禁 ≥ ${FAITH_GATE}）· 模型答复过校验 ${(modelRate * 100).toFixed(0)}%，其余用条款原文`);

  if (values["save-db"]) {
    const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"] });
    await pool.query("INSERT INTO eval_report (mode, passed, summary) VALUES ($1, $2, $3)", [
      live ? "kb-live" : "kb",
      s.passed && faithOk,
      JSON.stringify({ at: new Date().toISOString(), ...s, faithRate, modelRate, faq: faqResults, cases: results }),
    ]);
    await pool.end();
  }
  return s.passed && faithOk;
}

const passed = await main();
console.log(passed ? "知识检索评测通过" : "知识检索评测没通过");
process.exit(passed ? 0 : 1);
