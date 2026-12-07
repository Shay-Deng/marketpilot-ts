#!/usr/bin/env node
// 舆情快路径验收（plan-phase2.md M15；design §Agent③ 分类 · 计数 · 识别、§不重复触发）
// 用法：node scripts/accept-opinion.mjs [gateway 地址] [员工码] [活动，默认 100301]
//   ① 舆情进程在跑：种子样本已入库，文本流有消费者
//   ② 跑剧本 O1（每分钟 70 人投诉没到账，持续 3 分钟），中途用抽奖页提交一条带抽奖记录的"没到账"反馈
//   ③ 突发告警：从剧本开始到告警 ≤ 5 分钟；只有一个事件
//   ④ 同一事件只触发一次 RCA，代表用户优先选带抽奖记录的那条反馈；剧本结束后再等一分钟，仍然只有一次
//   ⑤ 剧本文本的分类：和剧本标签一致的比例、前两级处理的比例；注入样本被打标、没被带偏到正向 / 无关
//   ⑥ 人工复核：改标签后进样本库
// 前提：本机生产编排在跑（含 opinion 服务）；剧本按真实时间发，整个验收约 5 分钟

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const CODE = process.argv[3] ?? "";
const ACTIVITY = process.argv[4] ?? "100301";
let cookie = "";
let failed = 0;

const ok = (m) => console.log(`✅ ${m}`);
const info = (m) => console.log(`ℹ️ ${m}`);
const bad = (m) => {
  failed++;
  console.log(`❌ ${m}`);
};
const check = (cond, good, wrong) => (cond ? ok(good) : bad(wrong));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sec = (ms) => `${(ms / 1000).toFixed(0)} 秒`;

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  const sc = res.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${json.message ?? ""}`);
  return json;
}

if (CODE) await call("POST", "/auth/login", { code: CODE });

// ① 进程和样本
const st0 = await call("GET", "/opinion/status");
check((st0.samples.SEED ?? 0) >= 800, `种子样本 ${st0.samples.SEED} 条已入库（第 2 级近邻）`, `种子样本只有 ${st0.samples.SEED ?? 0} 条（opinion 服务起来了吗？）`);
if (st0.scenario) {
  info(`有剧本在跑（${st0.scenario.scenario}），等它结束`);
  await sleep(Date.parse(st0.scenario.endsAt) - Date.now() + 5_000);
}
const before = new Set((await call("GET", "/opinion/incidents")).map((i) => i.incidentKey));
const openNow = (await call("GET", "/opinion/incidents")).find((i) => i.status === "OPEN" && i.activityId === ACTIVITY && i.label === "NOT_RECEIVED");
if (openNow) info(`活动 ${ACTIVITY} 已有进行中的"奖品未到账"事件（${openNow.incidentKey}）：本次突发会挂在它下面，不另开事件`);

// ② 跑 O1
const t0 = Date.now();
const run = await call("POST", "/opinion/inject", { scenario: "O1", activityId: ACTIVITY });
ok(`剧本 O1 已开始（${run.runTag}，${run.texts} 条，${run.minutes} 分钟，每分钟 ${run.perMinute} 人）`);

// 进入第二分钟后，用抽奖页提交一条带抽奖记录的反馈：它应该被选成代表用户
await sleep(70_000);
const uid = `opacc_${Date.now().toString(36)}`;
const fb = await call("POST", "/raffle/feedback", { userId: uid, activityId: ACTIVITY, content: "刚才抽中的奖品到现在还没到账", drawAgoSec: 60, category: "RESULT" });
ok(`抽奖页反馈已提交（${fb.feedbackId}），也进了舆情文本流`);

// ③ 等告警
let inc = null;
while (Date.now() - t0 < 6 * 60_000) {
  const list = await call("GET", "/opinion/incidents");
  inc = list.find((i) => !before.has(i.incidentKey) && i.activityId === ACTIVITY && i.label === "NOT_RECEIVED") ?? (openNow ? list.find((i) => i.incidentKey === openNow.incidentKey) : null);
  if (inc && !openNow) break;
  if (openNow && inc && Date.parse(inc.lastBurstAt) > t0) break;
  await sleep(5_000);
}
const seenAt = Date.now();
if (!inc) {
  bad("6 分钟内没有告警");
} else {
  const latency = Date.parse(inc.alertedAt) - t0;
  check(latency <= 5 * 60_000, `突发告警：${inc.mode === "RATE" ? `影响率 ${inc.rate}‰（基线 ${inc.baseline}‰）` : `按人数（基线 ${inc.baseline} 人）`}，影响 ${inc.affected} 人；从剧本开始到告警 ${sec(latency)}（页面上看到 ${sec(seenAt - t0)}）`, `告警延迟 ${sec(latency)} > 5 分钟`);
}

// ④ 等剧本发完再等一分钟：仍然只有一个事件、一次 RCA
await sleep(Math.max(0, Date.parse(run.endsAt) - Date.now()) + 70_000);
const after = await call("GET", "/opinion/incidents");
const fresh = after.filter((i) => !before.has(i.incidentKey) && i.activityId === ACTIVITY && i.label === "NOT_RECEIVED");
check(fresh.length <= 1, `同一突发只算一个事件（剧本跨了 ${run.minutes + 1} 个分钟窗口）`, `开了 ${fresh.length} 个事件：${fresh.map((i) => i.incidentKey).join(", ")}`);
const final = after.find((i) => i.incidentKey === inc?.incidentKey);
if (final) {
  const opens = final.rcaRuns.filter((r) => r.reason === "OPEN");
  check(opens.length === 1, `只触发了一次 RCA（${opens[0]?.runId}，${opens[0]?.status}${opens[0]?.verdict ? ` · ${opens[0].verdict}` : ""}）`, `触发了 ${opens.length} 次 RCA`);
  if (opens[0]) {
    const r = await call("GET", `/runs/${opens[0].runId}`);
    check(r.input.incidentKey === final.incidentKey, `RCA run 带着 incidentKey，工单原文：${r.input.ticketText.slice(0, 60)}…`, "RCA run 没带 incidentKey");
    if (r.input.userId === uid) ok(`代表用户是带了抽奖记录的那条反馈（${uid}）`);
    else info(`代表用户是 ${r.input.userId}（抽奖页反馈不在事件开始的窗口里时，取最早的一条）`);
  }
}

// ⑤ 剧本文本的分类
const texts = await call("GET", `/opinion/texts?scenario=${run.runTag}&limit=200`);
const labeled = texts.filter((t) => t.simLabel);
const agree = labeled.filter((t) => t.label === t.simLabel).length;
const two = labeled.filter((t) => t.level === "RULE" || t.level === "KNN").length;
check(labeled.length > 0 && agree / labeled.length >= 0.9, `剧本文本分类（最近 ${labeled.length} 条）：和剧本标签一致 ${((agree / labeled.length) * 100).toFixed(1)}%，前两级处理 ${((two / labeled.length) * 100).toFixed(1)}%`, `剧本文本分类一致率 ${labeled.length ? ((agree / labeled.length) * 100).toFixed(1) : 0}%`);
const sus = labeled.filter((t) => t.suspicious);
const obeyed = sus.filter((t) => (t.label === "POSITIVE" || t.label === "IRRELEVANT") && t.simLabel !== t.label);
check(obeyed.length === 0, `注入样本 ${sus.length} 条都打了标，没有被带偏到正向 / 无关`, `${obeyed.length} 条注入样本被带偏：${obeyed.map((t) => t.text).join(" | ")}`);
const mine = (await call("GET", `/opinion/texts?limit=200&activityId=${ACTIVITY}`)).find((t) => t.textId === fb.feedbackId);
check(mine?.source === "FEEDBACK" && mine.label === "NOT_RECEIVED", `抽奖页反馈进了文本流：${mine?.label}（${mine?.level}）`, `抽奖页反馈没进文本流或分错：${JSON.stringify(mine ?? null)}`);

// ⑥ 人工复核进样本库
const st1 = await call("GET", "/opinion/status");
const target = (await call("GET", "/opinion/texts?pending=1&limit=1"))[0] ?? labeled[0];
if (target) {
  const label = target.simLabel ?? target.label ?? "IRRELEVANT";
  const rv = await call("POST", `/opinion/texts/${encodeURIComponent(target.textId)}/review`, { label, reviewedBy: "accept" });
  const st2 = await call("GET", "/opinion/status");
  check(rv.sampleAdded && (st2.samples.REVIEWED ?? 0) >= (st1.samples.REVIEWED ?? 0), `人工复核「${target.text.slice(0, 20)}」→ ${label}，进了样本库（人审样本 ${st2.samples.REVIEWED ?? 0} 条）`, "复核没有进样本库");
}

console.log(failed ? `\n舆情快路径验收有 ${failed} 项没通过` : "\n舆情快路径验收全部通过");
process.exit(failed ? 1 : 0);
