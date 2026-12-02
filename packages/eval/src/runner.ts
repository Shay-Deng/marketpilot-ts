import { FakeReadPort, loadOntologyYaml } from "@marketpilot/adapter-fake";
import { compileRcaGraph, MockModel, runRca } from "@marketpilot/agents-rca";
import type { RcaReport } from "@marketpilot/contracts";
import {
  BreakerRegistry,
  createReadPortTools,
  InMemoryEvidenceStore,
  InMemoryInvocationLog,
  InMemoryResultStore,
  type ModelGateway,
  ToolRegistry,
} from "@marketpilot/harness";
import { loadOntology } from "@marketpilot/operators";
import { generateDataset, type KeyEvidence, SCENARIO_IDS, SCENARIO_TITLES, type ScenarioAnswer, type ScenarioId } from "@marketpilot/simulator";
import type { Judge } from "./judge.js";
import { draftHallucinations, p0Violations } from "./rules.js";

// 评测 runner（plan.md M6）：F1–F8 × 普通版 / 干扰版 = 16 个用例，每个跑 N 次

export interface EvalCase {
  id: string;
  scenario: ScenarioId;
  distractor: boolean;
}

export const ALL_CASES: EvalCase[] = SCENARIO_IDS.flatMap((s) => [
  { id: s, scenario: s, distractor: false },
  { id: `${s}-d`, scenario: s, distractor: true },
]);

export interface CaseResult {
  caseId: string;
  scenario: ScenarioId;
  distractor: boolean;
  run: number;
  expected: ScenarioAnswer;
  verdict: RcaReport["verdict"] | "ERROR";
  stage: string | null;
  code: string | null;
  confidence: string | null;
  correct: boolean;
  falsePositive: boolean;
  keyCovered: number;
  keyTotal: number;
  citedKinds: string[];
  steps: number;
  modelRounds: number;
  durationMs: number;
  p0: string[];
  draftAssertions: number;
  draftHallucinated: number;
  judge?: { score: number; notes: string };
  error?: string;
  report?: RcaReport;
}

export interface SuiteOptions {
  n: number;
  seed?: number;
  users?: number;
  cases?: EvalCase[];
  // 给每个用例造一个模型；force-fail 时对指定场景换成会犯错的模型
  modelFor: (c: EvalCase) => ModelGateway;
  judge?: Judge;
  concurrency?: number;
  onResult?: (r: CaseResult) => void;
}

const ontology = loadOntology(loadOntologyYaml());

// 记下模型每次出的报告草稿，算断言级幻觉率
function recordingModel(inner: ModelGateway, drafts: unknown[]): ModelGateway {
  return {
    async call(req) {
      const res = await inner.call(req);
      if (req.purpose === "report") drafts.push(res.args);
      return res;
    },
  };
}

export async function runCase(c: EvalCase, run: number, o: SuiteOptions): Promise<CaseResult> {
  const ds = generateDataset({ scenario: c.scenario, seed: (o.seed ?? 42) + run, users: o.users ?? 200, distractor: c.distractor });
  const expected = ds.expected;
  const registry = new ToolRegistry();
  for (const t of createReadPortTools(new FakeReadPort(ds))) registry.register(t);
  const evidence = new InMemoryEvidenceStore();
  const drafts: unknown[] = [];
  const runId = `eval_${c.id}_${run}`;
  const started = Date.now();
  const base = { caseId: c.id, scenario: c.scenario, distractor: c.distractor, run, expected };

  try {
    const graph = compileRcaGraph({
      registry,
      ontology,
      model: recordingModel(o.modelFor(c), drafts),
      evidence,
      results: new InMemoryResultStore(),
      invocations: new InMemoryInvocationLog(),
      breakers: new BreakerRegistry(),
    });
    const state = await runRca(graph, { runId, input: { ticketText: ds.ticketText, reportedAt: ds.dataAsOf } });
    const report = state.finalReport!;
    const all = await evidence.list(runId);
    const byId = new Map(all.map((e) => [e.evidenceId, e]));
    const citedKinds = [...new Set(report.evidence.map((r) => String((byId.get(r.evidenceId)?.payload as { kind?: string } | undefined)?.kind ?? "RAW")))];
    const covered = expected.keyEvidence.filter((k: KeyEvidence) => citedKinds.includes(k)).length;
    const verdictOk = report.verdict === expected.verdict;
    const correct = verdictOk && (expected.verdict !== "ROOT_CAUSE_FOUND" || report.rootCause?.stage === expected.stage);
    const h = drafts.reduce<{ a: number; b: number }>(
      (acc, d) => {
        const x = draftHallucinations(d, all);
        return { a: acc.a + x.assertions, b: acc.b + x.hallucinated };
      },
      { a: 0, b: 0 },
    );
    const judged = o.judge ? await o.judge.judge(expected, SCENARIO_TITLES[c.scenario], report).catch((e: unknown) => ({ score: 0, notes: `评委失败：${String(e)}` })) : undefined;
    return {
      ...base,
      verdict: report.verdict,
      stage: report.rootCause?.stage ?? null,
      code: report.rootCause?.code ?? null,
      confidence: report.confidence,
      correct,
      falsePositive: expected.verdict === "NO_ISSUE" && report.verdict === "ROOT_CAUSE_FOUND",
      keyCovered: covered,
      keyTotal: expected.keyEvidence.length,
      citedKinds,
      steps: state.steps,
      modelRounds: state.modelRounds,
      durationMs: Date.now() - started,
      p0: p0Violations(report, all),
      draftAssertions: h.a,
      draftHallucinated: h.b,
      ...(judged ? { judge: judged } : {}),
      report,
    };
  } catch (err) {
    return {
      ...base,
      verdict: "ERROR",
      stage: null,
      code: null,
      confidence: null,
      correct: false,
      falsePositive: false,
      keyCovered: 0,
      keyTotal: expected.keyEvidence.length,
      citedKinds: [],
      steps: 0,
      modelRounds: 0,
      durationMs: Date.now() - started,
      p0: [],
      draftAssertions: 0,
      draftHallucinated: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runSuite(o: SuiteOptions): Promise<CaseResult[]> {
  const jobs = (o.cases ?? ALL_CASES).flatMap((c) => Array.from({ length: o.n }, (_, i) => ({ c, i })));
  const results: CaseResult[] = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const idx = next++;
      const { c, i } = jobs[idx]!;
      const r = await runCase(c, i, o);
      results[idx] = r;
      o.onResult?.(r);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency ?? 4) }, worker));
  return results;
}

// force-fail：对指定场景用"把预期结果误判成故障"的 Mock，验证门禁能拦住
export function mockModelFor(forceFail: ScenarioId[]): (c: EvalCase) => ModelGateway {
  return (c) => new MockModel(forceFail.includes(c.scenario) ? { falsePositive: true, fabricateEvidence: true } : {});
}
