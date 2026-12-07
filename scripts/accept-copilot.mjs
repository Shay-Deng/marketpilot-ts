#!/usr/bin/env node
// Copilot 真实底座验收（plan-phase2.md M11）：
//   一句话需求 → 反问 → 回答 → 方案过校验与模拟 → 网关试执行 → 审批卡 → 批准（gateway 签票据）→ 底座新建活动并装配 → 回读一致
//   重复批准被拒（只执行一次）；同一幂等键重复提交需求只建一个会话；改运行中活动的概率被拒；补库存走同一条审批链
// 用法：node scripts/accept-copilot.mjs [gateway 地址] [员工码]
//   本机叠加层：node scripts/accept-copilot.mjs http://127-0-0-1.sslip.io:8080/api <员工码>
// 前提：gateway 打开 COPILOT_ENABLED，worker / gateway 配了 AGENT_ADAPTER_URL，库里执行过 scripts/apply-agent-schema.sh
import { execFileSync } from "node:child_process";

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const CODE = process.argv[3] ?? "";
let cookie = "";
let failed = 0;
const ok = (m) => console.log(`✅ ${m}`);
const bad = (m) => {
  failed++;
  console.log(`❌ ${m}`);
};
const check = (cond, good, wrong) => (cond ? ok(good) : bad(wrong));

async function call(method, path, body, allow = []) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(120_000),
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const json = await res.json().catch(() => ({}));
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${path} → ${res.status} ${json.message ?? ""}`);
  return { status: res.status, ...json };
}

// 等会话停下（等回答 / 等审批）或结束
async function settle(runId, timeoutMs = 120_000) {
  const started = Date.now();
  for (;;) {
    const d = await call("GET", `/copilot/runs/${runId}`);
    if (["WAITING_INPUT", "WAITING_APPROVAL", "DONE", "FAILED", "CANCELLED"].includes(d.status)) return d;
    if (Date.now() - started > timeoutMs) throw new Error(`会话 ${runId} ${timeoutMs / 1000} 秒没停下（${d.status}）`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const stamp = Date.now().toString(36);
const day = (offset) => {
  const d = new Date(Date.now() + 8 * 3600_000 + offset * 86_400_000);
  return d.toISOString().slice(0, 10);
};

try {
  if (CODE) await call("POST", "/auth/login", { code: CODE });
  const st = await call("GET", "/copilot/status");
  if (!st.enabled) throw new Error("Copilot 没有启用");

  // 1. 缺人数和预算的需求 → 反问
  const request = `做一个「验收抽奖${stamp}」，${day(0)} 到 ${day(7)}，每人最多 10 次`;
  const key = `accept-${stamp}`;
  const created = await call("POST", "/copilot/runs", { request, idempotencyKey: key });
  const again = await call("POST", "/copilot/runs", { request, idempotencyKey: key });
  check(again.deduplicated && again.runId === created.runId, "同一幂等键重复提交只建一个会话", `重复提交建了新会话 ${again.runId}`);
  const runId = created.runId;
  let d = await settle(runId);
  check(d.status === "WAITING_INPUT" && d.pending?.kind === "QUESTION", `缺信息时反问：${d.pending?.questions?.join(" ") ?? ""}`, `没有反问（${d.status}）`);
  const wrongKind = await call("POST", `/copilot/runs/${runId}/approve`, { approver: "验收" }, [409]);
  check(wrongKind.status === 409, "等回答时不能批准", `等回答时批准返回 ${wrongKind.status}`);

  // 2. 回答 → 方案 → 审批卡
  await call("POST", `/copilot/runs/${runId}/answer`, { text: "预算 3 万，预计 5000 人" });
  d = await settle(runId);
  check(d.status === "WAITING_APPROVAL" && d.pending?.kind === "APPROVAL", "回答后生成方案、过校验、到审批", `没到审批（${d.status} ${d.error ?? ""} ${d.result?.message ?? ""}）`);
  const card = d.pending?.card;
  if (!card) throw new Error("没有审批卡");
  check(card.dryRun.status === "ACCEPTED", `网关试执行通过：${card.dryRun.message}`, `试执行没过：${card.dryRun.status} ${card.dryRun.message}`);
  const sim = card.simulation;
  check(sim && sim.costFen.worstCase <= sim.budgetFen, `最坏成本 ¥${(sim?.costFen.worstCase / 100).toFixed(2)} 不超预算 ¥${(sim?.budgetFen / 100).toFixed(0)}`, "最坏成本超预算");
  const rows = JSON.parse(card.payload.rows);
  const activityId = rows.raffleActivity.activity_id;
  const strategyId = rows.strategy.strategy_id;

  // 3. 批准 → 提交 → 回读
  await call("POST", `/copilot/runs/${runId}/approve`, { approver: "验收" });
  const dup = await call("POST", `/copilot/runs/${runId}/approve`, { approver: "验收" }, [409]);
  check(dup.status === 409, "重复批准被拒（只签一次票据、只执行一次）", `重复批准返回 ${dup.status}`);
  d = await settle(runId);
  const r = d.result;
  check(d.status === "DONE" && r?.outcome === "APPLIED", `已生效：${r?.message}`, `没生效：${d.status} ${r?.outcome} ${r?.message ?? d.error}`);
  check(r?.readback?.consistent === true, "回读：底座查找表和 TS 预期一致", `回读不一致：${r?.readback?.diffs?.join("；")}`);
  check(d.decisions.some((x) => x.decision === "APPROVE" && x.ticket_id), "审批留痕带票据号", "审批留痕没有票据号");

  // 4. 底座侧：Copilot 管理的活动、装配逐格对照
  const { status: _s, ...acts } = await call("GET", "/copilot/activities");
  const managed = Object.values(acts).find((a) => a && a.activityId === activityId);
  check(managed && managed.state === "ACTIVE", `活动 ${activityId} 已登记为 Copilot 管理（ACTIVE，漂移 ${managed?.drift ?? "无"}）`, `活动 ${activityId} 没登记：${JSON.stringify(managed)}`);
  try {
    const out = execFileSync("node", ["--import", "tsx", "scripts/armory-check.mjs", String(strategyId)], { encoding: "utf8" });
    ok(out.trim());
  } catch (e) {
    bad(`装配对照失败：${e.stdout ?? e.message}`);
  }

  // 5. 改运行中活动的概率 → 拒绝
  const refuse = await call("POST", "/copilot/runs", { request: `把活动 ${activityId} 的大奖概率调高一点`, idempotencyKey: `accept-refuse-${stamp}` });
  d = await settle(refuse.runId);
  check(d.result?.outcome === "REFUSED", `改运行中活动的概率被拒：${d.result?.message?.slice(0, 40)}…`, `没被拒：${d.result?.outcome}`);

  // 6. 补库存：同一条审批链
  const award = rows.strategyAward.find((a) => a.award_id !== 101) ?? rows.strategyAward[0];
  const stock = await call("POST", "/copilot/runs", { request: `活动 ${activityId} 奖品 ${award.award_id} 补库存 20 份`, idempotencyKey: `accept-stock-${stamp}` });
  d = await settle(stock.runId);
  check(d.pending?.kind === "APPROVAL" && d.pending.card.dryRun.status === "ACCEPTED", "补库存：试执行通过、到审批", `补库存没到审批：${d.status} ${d.result?.message ?? ""}`);
  if (d.pending?.kind === "APPROVAL") {
    await call("POST", `/copilot/runs/${stock.runId}/approve`, { approver: "验收" });
    d = await settle(stock.runId);
    check(d.result?.outcome === "APPLIED", `补库存已生效：${d.result?.message}`, `补库存没生效：${d.result?.message}`);
  }
  console.log(`\n新建的活动：${activityId}（策略 ${strategyId}）`);
} catch (err) {
  bad(err instanceof Error ? err.message : String(err));
}
console.log(failed ? `\n${failed} 项没通过` : "\nCopilot 验收全部通过");
process.exit(failed ? 1 : 0);
