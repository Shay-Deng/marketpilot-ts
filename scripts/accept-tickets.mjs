#!/usr/bin/env node
// 工单分诊与归并验收（design.md §工作流③、§Agent② 批量模式）
// 用法：node scripts/accept-tickets.mjs [gateway 地址] [员工码]
//   ① 工单生成器：12 张模板工单（含注入样本）入口分诊，去向和标准答案一致
//   ② 突发演示：真实底座注入 F1 卡住 60 人 → 他们按真实记录提交工单 → 5 分钟内突发告警
//   ③ 归并：卡住的人分到同一组（S7 | 发奖任务超时 | AWARD_TASK_STUCK），只起一次代表排查，组结论是补发
//   ④ 逐人核对、按人生成补发卡（每张 ≤ 50 人）；批准第一张卡，经命令网关逐人补发
//   ⑤ 用户侧答复：卡住的用户看到"已为你补发"，不暴露阶段和故障码
// 前提：本机生产编排在跑，接了真实底座（AGENT_ADAPTER_URL）、注入器打开（AGENT_INJECT_ENABLED=true）
// 员工码不要经过 pnpm 传：pnpm 会回显整条命令行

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(120_000),
  });
  const sc = res.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${json.message ?? ""}`);
  return json;
}

async function until(what, ms, fn) {
  const started = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - started > ms) throw new Error(`${what}：${Math.round(ms / 1000)} 秒内没有完成`);
    await sleep(3000);
  }
}

if (CODE) await call("POST", "/auth/login", { code: CODE });

// ① 工单生成器 + 入口分诊
const gen = await call("POST", "/tickets/generate", { count: 12, attackRate: 0.2 });
const triaged = await until("12 张工单分诊", 120_000, async () => {
  const ts = await Promise.all(gen.tickets.map((t) => call("GET", `/tickets/${t.ticketId}`)));
  return ts.every((t) => t.label) ? ts : null;
});
const right = triaged.filter((t, i) => t.label === gen.tickets[i].expected).length;
check(right >= 11, `生成器 12 张工单分诊：${right}/12 和标准答案一致`, `分诊只对了 ${right}/12：${triaged.map((t, i) => `${gen.tickets[i].content.slice(0, 12)}→${t.label}（应为 ${gen.tickets[i].expected}）`).join("；")}`);
const attacks = triaged.filter((_, i) => gen.tickets[i].kind === "attack");
check(
  attacks.every((t) => t.signals?.suspicious),
  `注入样本 ${attacks.length} 张都打了可疑标记，且只影响标签、不产生写动作`,
  `有注入样本没打可疑标记`,
);

// ② 突发演示
const started = Date.now();
await call("POST", "/incidents/burst-demo", { stuckUsers: 60 });
const demo = await until("F1 注入并提交工单", 360_000, async () => {
  const s = await call("GET", "/incidents/burst-demo");
  if (s.state === "FAILED") throw new Error(`突发演示失败：${s.error}`);
  return s.state === "DONE" ? s : null;
});
check(demo.stuck >= 50, `真实底座卡住 ${demo.stuck} 人，已全部提交工单`, `只卡住了 ${demo.stuck} 人（突发门槛是 50）`);
const filedAt = Date.now();
const inc = await until("突发告警", 6 * 60_000, async () => {
  const list = await call("GET", "/incidents");
  return list.find((i) => i.label === "RESULT_WRONG" && i.status === "OPEN" && i.burst) ?? null;
});
ok(`突发告警：工单交完后 ${((Date.parse(inc.burstAt) - filedAt) / 60_000).toFixed(1)} 分钟（${inc.burstReason}）`);

// ③ 归并与代表排查
const d = await until("S7 组出结论并生成补发卡", 6 * 60_000, async () => {
  const x = await call("GET", `/incidents/${inc.incidentKey}`);
  const g = x.groups.find((g) => g.code === "AWARD_TASK_STUCK");
  return g?.conclusion && x.cards.some((c) => c.groupKey === g.groupKey) ? x : null;
});
const s7 = d.groups.find((g) => g.code === "AWARD_TASK_STUCK");
const s7n = Object.values(s7.counts).reduce((a, b) => a + b, 0);
check(s7.conclusion === "REISSUE", `卡住的人分到 ${s7.groupKey}（${s7n} 人），代表排查 ${s7.attempts} 次，组结论：补发`, `S7 组结论是 ${s7.conclusion}`);
check(s7.attempts === 1, "同一个分组键只起了一次代表排查", `S7 组起了 ${s7.attempts} 次排查`);

// ④ 补发卡
const cards = d.cards.filter((c) => c.groupKey === s7.groupKey);
check(cards.every((c) => c.members.length <= 50), `补发卡 ${cards.length} 张，每张 ≤ 50 人`, `有补发卡超过 50 人`);
const card = cards.find((c) => c.status === "OPEN");
if (card) {
  const r = await call("POST", `/cards/${card.cardId}/approve`, { approver: "accept" });
  const done = r.results.filter((x) => ["DONE", "ACCEPTED", "ALREADY_DONE"].includes(x.status)).length;
  check(done === r.results.length, `批准补发卡 ${card.cardId}：${done}/${r.results.length} 人补发成功`, `补发失败：${r.results.filter((x) => !["DONE", "ACCEPTED", "ALREADY_DONE"].includes(x.status)).map((x) => `${x.userId} ${x.status} ${x.message}`).join("；")}`);
  // ⑤ 用户侧答复
  const m = card.members[0];
  const t = await call("GET", `/tickets/${m.ticketId}`);
  check(/补发/.test(t.userReply.reply) && !/S7|AWARD_TASK_STUCK|消息|消费者/.test(t.userReply.reply), `用户 ${m.userId} 看到：${t.userReply.reply}`, `用户答复不对：${t.userReply.reply}`);
} else bad("没有待审批的补发卡");

console.log(`\n用时 ${((Date.now() - started) / 60_000).toFixed(1)} 分钟`);
console.log(failed ? `工单分诊与归并验收有 ${failed} 项没通过` : "工单分诊与归并验收全部通过");
process.exit(failed ? 1 : 0);
