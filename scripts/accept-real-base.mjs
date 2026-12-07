#!/usr/bin/env node
// 真实底座验收：在大营销上注入 F1～F7（F7 风控中台由适配层模拟）→ 提交排查 → 核对结论 → F1 的补发走审批卡（试执行 → 批准 → 回读）→ 重复批准幂等 → 恢复底座
// 用法：node scripts/accept-real-base.mjs [gateway 地址] [员工码] [轮数]（配了 STAFF_CODES 时要用员工码）
//   本机：node scripts/accept-real-base.mjs http://127.0.0.1:3000
//   线上：node scripts/accept-real-base.mjs https://demo.example.com/api mp-demo-1 3
// 前提：gateway / worker 配了 AGENT_ADAPTER_URL，agent-adapter 打开了注入器（AGENT_INJECT_ENABLED=true），F2 / F3 / F4 / F5 还要配 BASE_LOG_PATH

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const CODE = process.argv[3] ?? "";
const ROUNDS = Number(process.argv[4] ?? 1);
let cookie = "";
let failed = 0;

const ok = (m) => console.log(`✅ ${m}`);
const bad = (m) => {
  failed++;
  console.log(`❌ ${m}`);
};
const check = (cond, good, wrong) => (cond ? ok(good) : bad(wrong));

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(180_000),
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${json.message ?? ""}`);
  return json;
}

async function runTicket(inj) {
  const { runId } = await call("POST", "/runs", {
    agent: "rca",
    idempotencyKey: `accept-real-${inj.targetUserId}-${Date.now()}`,
    input: { ticketText: inj.ticketText, reportedAt: inj.reportedAt },
  });
  const started = Date.now();
  for (;;) {
    const run = await call("GET", `/runs/${runId}`);
    if (["DONE", "FAILED", "CANCELLED"].includes(run.status)) return { ...run, ms: Date.now() - started };
    if (Date.now() - started > 180_000) throw new Error(`run ${runId} 3 分钟没结束`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

if (CODE) await call("POST", "/auth/login", { code: CODE });
const status = await call("GET", "/base/status");
if (!status.configured) throw new Error("gateway 没有配置真实底座（AGENT_ADAPTER_URL）");
if (!status.health?.injectEnabled) throw new Error("agent-adapter 没有打开注入器（AGENT_INJECT_ENABLED=true）");
ok(`真实底座在线：MySQL ${status.health.baseMysql} · Redis ${status.health.redis} · ES ${status.health.es} · 发奖消费者 ${status.health.sendAwardConsumers}`);

// F2 / F3 / F4 / F5 需要底座日志索引（agent-adapter 配了 BASE_LOG_PATH）；没配就跳过
const logIndexed = status.health.decisionLog?.enabled === true;
if (!logIndexed) console.log("⚠️ agent-adapter 没有配 BASE_LOG_PATH，跳过 F2 / F3 / F4 / F5");
// ONLY=F4,F2 只跑这几个场景（对比实验用）
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(",")) : null;
const SCENARIOS = (status.scenarios ?? [])
  .map((s) => s.id)
  .filter((id) => logIndexed || !["F2", "F3", "F4", "F5"].includes(id))
  .filter((id) => !ONLY || ONLY.has(id));
const tally = Object.fromEntries(SCENARIOS.map((id) => [id, [0, 0]]));
for (let round = 1; round <= ROUNDS; round++) {
  for (const scenario of SCENARIOS) {
    const inj = await call("POST", "/base/inject", { scenario });
    const run = await runTicket(inj);
    const r = run.report ?? {};
    const exp = inj.expected;
    const hit = r.verdict === exp.verdict && (exp.stage == null || (r.rootCause?.stage === exp.stage && r.rootCause?.code === exp.code));
    tally[scenario][1]++;
    if (hit) tally[scenario][0]++;
    const label = `第 ${round} 轮 ${scenario}（${inj.targetUserId}）：${r.verdict ?? run.status} ${r.rootCause ? `${r.rootCause.stage}/${r.rootCause.code}` : ""} · 置信度 ${r.confidence ?? "-"} · ${(run.ms / 1000).toFixed(1)}s`;
    check(hit, label, `${label}，期望 ${exp.verdict} ${exp.stage ? `${exp.stage}/${exp.code}` : ""}`);

    if (scenario !== "F1" || !hit) continue;
    const i = (r.actions ?? []).findIndex((a) => a.type === "REISSUE_AWARD" && a.payload);
    if (i < 0) {
      bad("报告里没有绑定订单的 REISSUE_AWARD 动作");
      continue;
    }
    const preview = await call("POST", `/runs/${run.runId}/actions/${i}/preview`, {});
    check(preview.status === "ACCEPTED", `试执行通过：${preview.message}`, `试执行没通过：${preview.status} ${preview.message}`);
    const done = await call("POST", `/runs/${run.runId}/actions/${i}/approve`, { approver: "验收脚本" });
    check(done.status === "DONE", `批准执行：${done.message}`, `批准执行：${done.status} ${done.message}`);
    const again = await call("POST", `/runs/${run.runId}/actions/${i}/approve`, { approver: "验收脚本" });
    check(again.status === "ALREADY_DONE", "重复批准被幂等拦下（ALREADY_DONE）", `重复批准返回 ${again.status}`);
  }
}

const restored = await call("POST", "/base/reset", {});
ok(`底座已恢复（撤销 ${restored.restored} 处注入改动）`);
console.log(`\n结论准确率：${SCENARIOS.map((id) => `${id} ${tally[id][0]}/${tally[id][1]}`).join(" · ")}`);
process.exit(failed ? 1 : 0);
