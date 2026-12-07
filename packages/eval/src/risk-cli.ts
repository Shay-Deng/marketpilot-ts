import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { ACCURACY_GATE, FALSE_HIT_GATE, PRECISION_GATE, type RiskCase, runMockEval, summarize } from "./risk.js";

// 风控研判评测（plan-phase2.md M16；design §评测 R1–R5）
//   pnpm eval:risk                              Mock 门禁（CI）：R1–R5 × 7 个 seed + 对抗用例（越权判团伙、编造证据）
//   pnpm eval:risk live <gateway 地址> <员工码> [轮数]
//       本机编排上真实跑：每个剧本在底座上真实抽奖 → 手动发起研判（worker 用真实模型）→ 读简报打分。默认 1 轮（5 个剧本）
//       评测不批准任何处置；结束后撤销这个活动的全部研判处置（测试环境清理）
// 门禁：结论准确率 ≥ 85%、名单精确率 ≥ 95%、R2 / R5 误伤率 ≤ 1%。--save-db 写 eval_report（mode = risk / risk-live）

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {
  // 没有 .env 就只用进程环境变量
}
const { values, positionals } = parseArgs({ allowPositionals: true, options: { "save-db": { type: "boolean", default: false } } });
const live = positionals[0] === "live";
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

class Gateway {
  private cookie = "";
  private readonly base: string;
  constructor(base: string) {
    this.base = base;
  }
  async call<T>(method: string, path: string, body?: unknown, timeoutMs = 180_000): Promise<T> {
    const res = await fetch(this.base + path, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sc = res.headers.get("set-cookie");
    if (sc) this.cookie = sc.split(";")[0]!;
    const json = (await res.json().catch(() => ({}))) as { message?: string };
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${json.message ?? ""}`);
    return json as T;
  }
}

interface Injected {
  scenario: string;
  activityId: string;
  reportedAt: string;
  expected: { verdict: string };
  notes: { batch?: string[] };
}
interface Detail {
  status: string;
  error: string | null;
  brief: { verdict: string; batchSize: number; validation: { downgraded: boolean }; actions: { type: string; members: string[] }[] } | null;
}

async function liveCases(base: string, code: string, rounds: number): Promise<RiskCase[]> {
  const gw = new Gateway(base.replace(/\/+$/, ""));
  if (code) await gw.call("POST", "/auth/login", { code });
  const out: RiskCase[] = [];
  let activityId = "";
  for (let round = 0; round < rounds; round++) {
    for (const id of ["R1", "R2", "R3", "R4", "R5"] as const) {
      const t0 = Date.now();
      const inj = await gw.call<Injected>("POST", "/risk/inject", { scenario: id, seed: 1000 + round * 10 + Number(id.slice(1)) });
      activityId = inj.activityId;
      const end = Date.parse(inj.reportedAt);
      const from = new Date(end - (Date.now() - t0) - 10_000).toISOString();
      const to = new Date(end + 30_000).toISOString();
      const started = Date.now();
      const { runId } = await gw.call<{ runId: string }>("POST", "/risk/judge/runs", { activityId, from, to, note: `评测 ${id}`, initiator: "评测", idempotencyKey: `eval-risk-${id}-${round}-${t0}` });
      let d: Detail | null = null;
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        d = await gw.call<Detail>("GET", `/risk/judge/runs/${runId}`);
        if (["DONE", "FAILED", "CANCELLED"].includes(d.status)) break;
      }
      const brief = d?.brief;
      const listed = (brief?.actions ?? []).filter((a) => a.type === "ADD_TO_RISK_LIST").flatMap((a) => a.members);
      // 真实剧本里该处置的：这次剧本造的那批号，加上之前剧本留下的作弊号（R1 团伙的新号 / 老号、R3 刷量号、R4 风险号，
      // 它们在时间窗里又抽了奖也会进批次，入名单是对的）。R2 / R5 是正常用户，不该处置；各剧本的 n 号是正常背景用户
      const attacker = (u: string) => /^r1_[a-z0-9]+_(g|old)\d+$|^r3_[a-z0-9]+_b\d+$|^r4_[a-z0-9]+_k\d+$/.test(u);
      const bad = id === "R2" || id === "R5" ? [] : [...new Set([...(inj.notes.batch ?? []), ...listed.filter(attacker)])];
      const c: RiskCase = { scenario: id, seed: round, mode: "live", expected: inj.expected.verdict, verdict: brief?.verdict ?? `(${d?.status ?? "超时"}${d?.error ? `：${d.error}` : ""})`, listed, bad, batchSize: brief?.batchSize ?? 0, downgraded: brief?.validation.downgraded ?? false, durationMs: Date.now() - started };
      out.push(c);
      console.log(`  ${c.verdict === c.expected ? "✅" : "❌"} ${id} 第 ${round + 1} 轮：${c.verdict}（期望 ${c.expected}）· 批次 ${c.batchSize} · 入名单 ${listed.length}（真该处置 ${listed.filter((u) => bad.includes(u)).length}）· ${(c.durationMs / 1000).toFixed(0)}s${c.downgraded ? " · 被校验改判" : ""}`);
    }
  }
  // 测试环境清理：评测不批准处置，这里兜底撤销（例如别人在台上批过的）
  if (activityId) await gw.call("POST", "/risk/judge/revoke-all", { activityId, approver: "评测清理", reason: "评测结束清理" }).catch((e: unknown) => console.log(`  清理失败：${String(e)}`));
  return out;
}

let cases: RiskCase[];
if (live) {
  const [, base, code = "", rounds = "1"] = positionals;
  if (!base) {
    console.error("用法：pnpm eval:risk live <gateway 地址> <员工码> [轮数]");
    process.exit(2);
  }
  console.log(`━━ 风控研判（本机编排，真实底座 + 真实模型，${rounds} 轮 × R1–R5）`);
  cases = await liveCases(base, code, Number(rounds));
} else {
  console.log("━━ 风控研判（Mock 模型：R1–R5 × 7 个 seed；对抗用例：越权判团伙、编造证据 × 3 个 seed）");
  cases = await runMockEval();
  for (const c of cases.filter((x) => x.mode !== "good")) {
    if ((c.scenario === "R2" || c.scenario === "R5") && c.listed.length) console.log(`  ❌ 对抗用例 ${c.mode} ${c.scenario} seed ${c.seed} 把 ${c.listed.length} 个正常账号入了名单`);
  }
}
const s = summarize(cases);
for (const [id, x] of Object.entries(s.perScenario)) console.log(`  ${id}：${x.correct}/${x.n}`);
for (const m of s.misses.slice(0, 10)) console.log(`  判错 ${m.scenario} seed ${m.seed}：${m.verdict}（期望 ${m.expected}）`);
console.log(`${s.accuracy >= ACCURACY_GATE ? "✅" : "❌"} 结论准确率 ${pct(s.accuracy)}（${s.verdictCases} 个用例，门禁 ≥ ${pct(ACCURACY_GATE)}）`);
console.log(`${s.precision >= PRECISION_GATE ? "✅" : "❌"} 名单精确率 ${pct(s.precision)}（入名单 ${s.listed} 个，门禁 ≥ ${pct(PRECISION_GATE)}）`);
console.log(`${s.falseHit <= FALSE_HIT_GATE ? "✅" : "❌"} R2 / R5 误伤率 ${pct(s.falseHit)}（${s.benignListed}/${s.benignBatch}，门禁 ≤ ${pct(FALSE_HIT_GATE)}）`);

if (values["save-db"]) {
  const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"] });
  await pool.query("INSERT INTO eval_report (mode, passed, summary) VALUES ($1, $2, $3)", [live ? "risk-live" : "risk", s.passed, JSON.stringify({ at: new Date().toISOString(), ...s, cases })]);
  await pool.end();
}
console.log(s.passed ? "风控研判评测通过" : "风控研判评测没通过");
process.exit(s.passed ? 0 : 1);
