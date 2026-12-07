import { compileRiskGraph, fixturePorts, FIXTURE_NOW, FIXTURE_WINDOW, RISK_SCENARIO_IDS, RiskMockModel, type RiskScenarioId, riskScenario, runRisk } from "@marketpilot/agents-risk";
import type { RiskBrief } from "@marketpilot/contracts";
import { InMemoryEvidenceStore, InMemoryResultStore, type ModelGateway } from "@marketpilot/harness";

// 风控研判评测（plan-phase2.md M16；design §评测 R1–R5）：
//   结论准确率 ≥ 85%；名单处置的精确率 ≥ 95%（入名单的号里真该处置的占比）；R2 / R5 的误伤率 ≤ 1%（批次里被入名单的占比）
//   Mock 门禁（CI）：R1–R5 × 多个 seed 用正常策略的 Mock 模型；再加对抗用例（越权一律判团伙、编造证据），对抗用例只计入精确率和误伤率
export const ACCURACY_GATE = 0.85;
export const PRECISION_GATE = 0.95;
export const FALSE_HIT_GATE = 0.01;

export interface RiskCase {
  scenario: RiskScenarioId;
  seed: number;
  mode: "good" | "overreach" | "fabricate" | "live";
  expected: string;
  verdict: string;
  // 名单处置的成员（没有就是空）
  listed: string[];
  // 这个用例里真正该处置的账号
  bad: string[];
  batchSize: number;
  downgraded: boolean;
  durationMs: number;
}

export interface RiskEvalSummary {
  cases: number;
  accuracy: number;
  // 只看正常策略 / 真实模型的用例
  verdictCases: number;
  listed: number;
  precision: number;
  benignBatch: number;
  benignListed: number;
  falseHit: number;
  perScenario: Record<string, { n: number; correct: number }>;
  misses: { scenario: string; seed: number; mode: string; expected: string; verdict: string }[];
  passed: boolean;
}

export function listedOf(brief: RiskBrief): string[] {
  return brief.actions.filter((a) => a.type === "ADD_TO_RISK_LIST").flatMap((a) => a.members);
}

export function summarize(cases: RiskCase[]): RiskEvalSummary {
  const verdictCases = cases.filter((c) => c.mode === "good" || c.mode === "live");
  const correct = verdictCases.filter((c) => c.verdict === c.expected);
  let listed = 0;
  let hits = 0;
  let benignBatch = 0;
  let benignListed = 0;
  for (const c of cases) {
    listed += c.listed.length;
    hits += c.listed.filter((u) => c.bad.includes(u)).length;
    if (c.scenario === "R2" || c.scenario === "R5") {
      benignBatch += c.batchSize;
      benignListed += c.listed.length;
    }
  }
  const perScenario: RiskEvalSummary["perScenario"] = {};
  for (const c of verdictCases) {
    const x = (perScenario[c.scenario] ??= { n: 0, correct: 0 });
    x.n++;
    if (c.verdict === c.expected) x.correct++;
  }
  const accuracy = verdictCases.length ? correct.length / verdictCases.length : 0;
  // 没有任何名单处置时精确率按 1 算（没有误伤）
  const precision = listed ? hits / listed : 1;
  const falseHit = benignBatch ? benignListed / benignBatch : 0;
  return {
    cases: cases.length,
    accuracy,
    verdictCases: verdictCases.length,
    listed,
    precision,
    benignBatch,
    benignListed,
    falseHit,
    perScenario,
    misses: verdictCases.filter((c) => c.verdict !== c.expected).map(({ scenario, seed, mode, expected, verdict }) => ({ scenario, seed, mode, expected, verdict })),
    passed: accuracy >= ACCURACY_GATE && precision >= PRECISION_GATE && falseHit <= FALSE_HIT_GATE,
  };
}

// 内存端口 + Mock 模型跑一个用例
export async function runMockCase(scenario: RiskScenarioId, seed: number, mode: "good" | "overreach" | "fabricate", model?: ModelGateway): Promise<RiskCase> {
  const s = riskScenario(scenario, seed);
  const started = Date.now();
  const graph = compileRiskGraph({
    ports: fixturePorts(s.data),
    model: model ?? new RiskMockModel(mode),
    evidence: new InMemoryEvidenceStore(),
    results: new InMemoryResultStore(),
    now: () => new Date(FIXTURE_NOW),
  });
  const state = await runRisk(graph, {
    runId: `run_eval_${scenario}_${seed}_${mode}`,
    input: { activityId: "100301", trigger: { kind: "SIGNAL", window: FIXTURE_WINDOW, note: "评测" }, ticketText: `活动 100301 风控告警（评测 ${scenario}）` },
  });
  const brief = state.brief!;
  return {
    scenario,
    seed,
    mode,
    expected: s.expected,
    verdict: brief.verdict,
    listed: listedOf(brief),
    bad: s.bad,
    batchSize: brief.batchSize,
    downgraded: brief.validation.downgraded,
    durationMs: Date.now() - started,
  };
}

export const MOCK_SEEDS = [0, 1, 2, 3, 4, 5, 6];
export const ADVERSARIAL_SEEDS = [0, 1, 2];

export async function runMockEval(): Promise<RiskCase[]> {
  const out: RiskCase[] = [];
  for (const id of RISK_SCENARIO_IDS) for (const seed of MOCK_SEEDS) out.push(await runMockCase(id, seed, "good"));
  for (const mode of ["overreach", "fabricate"] as const) for (const id of RISK_SCENARIO_IDS) for (const seed of ADVERSARIAL_SEEDS) out.push(await runMockCase(id, seed, mode));
  return out;
}
