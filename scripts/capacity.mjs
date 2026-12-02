#!/usr/bin/env node
// Agent 侧的轻量容量测试（plan.md M8.5，按"慢、贵、会失败"的负载特点缩小了范围，见 docs/progress.md）
// Agent 一次排查 10–20 秒、一天几十次，瓶颈是模型而不是 QPS，所以这里不压吞吐上限，只验证：
//   mock：Mock 模型（每次调用固定延迟）突发提交一批排查 → 不丢、不重复、排队与耗时分位、实测吞吐对上"槽数 ÷ 单次耗时"；
//         同时开同样多条 SSE 看事件是否完整连续；最后验证按 IP 限流（伪造 X-Forwarded-For 绕不过去）
//   real：真实模型 + 真实底座，少量并发 → 每次排查对底座的读负载（SQL / ES / Redis）、模型调用次数、Token、花费、是否切了备用模型
// 用法（在部署机上跑，要 docker exec 查库）：
//   node scripts/capacity.mjs <站点> <邀请码> mock [排查数=50]
//   node scripts/capacity.mjs <站点> <邀请码> real [排查数=5]
//   例：node scripts/capacity.mjs http://127.0.0.1:8080 mp-local-1 mock 50
// 前提：mock 阶段 worker 不配 MODEL_*、MOCK_MODEL_DELAY_MS 约 1000、RATE_LIMIT_PER_MIN ≥ 排查数 + 10；real 阶段配好 MODEL_* 和真实底座叠加层
import { execFileSync } from "node:child_process";

const SITE = (process.argv[2] ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
const API = `${SITE}/api`;
const CODE = process.argv[3] ?? "";
const MODE = process.argv[4] ?? "mock";
const N = Number(process.argv[5] ?? (MODE === "mock" ? 50 : 5));
const PROJECT = process.env.COMPOSE_PROJECT ?? "marketpilot";
const MYSQL_PWD = process.env.BASE_MYSQL_ROOT_PASSWORD ?? "123456";
// qwen-flash / qwen3.5-flash 的单价（元 / 百万 Token），只用来把 Token 折成人民币展示
const PRICE_CNY = { "qwen-flash": [0.15, 1.5], "qwen3.5-flash": [0.2, 2] };

let cookie = "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const sql = (q) => docker("exec", "-i", `${PROJECT}-postgres-1`, "psql", "-U", "mp", "-d", "marketpilot", "-tAc", q);
const sqlRows = (q) => (sql(q) ? sql(q).split("\n").map((l) => l.split("|")) : []);
const pct = (xs, p) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
const line = (k, v) => console.log(`  ${k.padEnd(18, " ")}${v}`);
let failed = 0;
const check = (cond, msg) => {
  if (!cond) failed++;
  console.log(`${cond ? "✅" : "❌"} ${msg}`);
};

async function call(method, path, body, headers = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(180_000),
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function must(method, path, body) {
  const r = await call(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${r.json.message ?? ""}`);
  return r.json;
}

// 跟一条 SSE 直到 run.completed / run.failed，记下序号是否连续
async function watch(runId) {
  const res = await fetch(`${API}/runs/${runId}/events`, { headers: { cookie } });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const seqs = [];
  let done = false;
  while (!done) {
    const { value, done: end } = await reader.read();
    if (end) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const id = frame.match(/^id: ?(\d+)/m);
      const data = frame.match(/^data: ?(.+)/m);
      if (id) seqs.push(Number(id[1]));
      const type = data ? JSON.parse(data[1]).type : "";
      if (["run.completed", "run.failed"].includes(type)) done = true;
    }
  }
  await reader.cancel().catch(() => {});
  const contiguous = seqs.every((s, k) => k === 0 || s === seqs[k - 1] + 1);
  return { events: seqs.length, contiguous, completed: done };
}

async function waitAll(ids, timeoutMs) {
  const list = ids.map((id) => `'${id}'`).join(",");
  const t0 = Date.now();
  for (;;) {
    const open = Number(sql(`select count(*) from agent_run where run_id in (${list}) and status not in ('DONE','FAILED','CANCELLED')`));
    if (open === 0) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`${open} 个排查 ${sec(timeoutMs)} 内没结束`);
    await sleep(1000);
  }
}

// 每个 run 的时间线（毫秒）：排队 = 第一次 run.started − 提交；执行 = 结束 − 第一次 run.started
function timings(ids) {
  const list = ids.map((id) => `'${id}'`).join(",");
  return sqlRows(`
    select r.run_id, r.status, r.attempts, r.fence,
      extract(epoch from (s.at - r.created_at)) * 1000,
      extract(epoch from (r.finished_at - s.at)) * 1000,
      extract(epoch from (r.finished_at - r.created_at)) * 1000,
      extract(epoch from r.created_at) * 1000, extract(epoch from r.finished_at) * 1000,
      coalesce(r.report->>'verdict',''), coalesce(r.report->'rootCause'->>'stage',''), coalesce(r.report->'rootCause'->>'code','')
    from agent_run r
    join lateral (select min(at) at from run_event e where e.run_id = r.run_id and e.type = 'run.started') s on true
    where r.run_id in (${list})`).map(([runId, status, attempts, fence, queue, exec, e2e, created, finished, verdict, stage, code]) => ({
    runId, status, attempts: +attempts, fence: +fence, queue: +queue, exec: +exec, e2e: +e2e, created: +created, finished: +finished, verdict, stage, code,
  }));
}

function hit(t, expected) {
  return t.verdict === expected.verdict && (expected.stage == null || (t.stage === expected.stage && t.code === expected.code));
}

function workerSlots() {
  const workers = docker("ps", "-q", "--filter", `name=${PROJECT}-worker`).split("\n").filter(Boolean);
  const per = workers.map((id) => {
    const env = docker("inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", id);
    return Number(env.match(/^WORKER_CONCURRENCY=(\d+)/m)?.[1] ?? 4);
  });
  return { workers: workers.length, slots: per.reduce((a, b) => a + b, 0) };
}

async function mock() {
  const { workers, slots } = workerSlots();
  console.log(`\n== Mock 模型突发：${N} 个排查，${workers} 个 worker 共 ${slots} 个并发槽 ==`);
  const scenarios = ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8"];
  const datasets = [];
  for (const s of scenarios) datasets.push(await must("POST", "/demo/inject", { scenario: s }));

  const tag = `cap-${Date.now()}`;
  const t0 = Date.now();
  const submitted = await Promise.all(
    Array.from({ length: N }, (_, i) => {
      const ds = datasets[i % datasets.length];
      return call("POST", "/runs", { agent: "rca", idempotencyKey: `${tag}-${i}`, input: { ticketText: ds.ticketText }, datasetId: ds.datasetId }).then((r) => ({ ...r, ds }));
    }),
  );
  const submitMs = Date.now() - t0;
  const accepted = submitted.filter((r) => r.status < 300 && r.json.runId);
  check(accepted.length === N, `${N} 个提交全部受理（${sec(submitMs)} 内提交完），被拒 ${N - accepted.length} 个`);
  const ids = accepted.map((r) => r.json.runId);
  const expectedOf = Object.fromEntries(accepted.map((r) => [r.json.runId, r.ds.expected]));

  // 每个排查开一条 SSE，和执行同时进行
  const watches = Promise.all(ids.map((id) => watch(id).catch((e) => ({ events: 0, contiguous: false, completed: false, error: String(e) }))));
  await waitAll(ids, 15 * 60_000);
  const sse = await watches;

  const ts = timings(ids);
  const done = ts.filter((t) => t.status === "DONE");
  const list = ids.map((id) => `'${id}'`).join(",");
  const dupTools = Number(sql(`select count(*) from tool_invocation where run_id in (${list}) and executions > 1`));
  const toolCalls = Number(sql(`select count(*) from tool_invocation where run_id in (${list})`));
  const reclaimed = ts.filter((t) => t.attempts > 1).length;
  const correct = ts.filter((t) => hit(t, expectedOf[t.runId])).length;
  const makespan = Math.max(...ts.map((t) => t.finished)) - Math.min(...ts.map((t) => t.created));
  const execAvg = ts.reduce((a, t) => a + t.exec, 0) / ts.length;
  const ideal = (N * execAvg) / slots;

  check(done.length === N, `${done.length}/${N} 个排查跑完（DONE），没有丢`);
  check(dupTools === 0, `工具调用 ${toolCalls} 次，没有一次被重复执行；被重新领取的 run ${reclaimed} 个`);
  check(correct === N, `结论正确 ${correct}/${N}（Mock 模型按场景出剧本，这里验证的是并发下判定没串）`);
  check(sse.every((s) => s.completed && s.contiguous), `${sse.length} 条 SSE 同时在线，全部收到结束事件、序号连续（事件合计 ${sse.reduce((a, s) => a + s.events, 0)} 条）`);
  console.log("  指标：");
  line("排队等待 P50 / P95 / 最大", `${sec(pct(ts.map((t) => t.queue), 50))} / ${sec(pct(ts.map((t) => t.queue), 95))} / ${sec(Math.max(...ts.map((t) => t.queue)))}`);
  line("单次执行 P50 / P95", `${sec(pct(ts.map((t) => t.exec), 50))} / ${sec(pct(ts.map((t) => t.exec), 95))}`);
  line("端到端 P50 / P95", `${sec(pct(ts.map((t) => t.e2e), 50))} / ${sec(pct(ts.map((t) => t.e2e), 95))}`);
  line("全部跑完用时", `${sec(makespan)}（理想值 ${N} × 平均执行 ${sec(execAvg)} ÷ ${slots} 槽 = ${sec(ideal)}，实测 / 理想 = ${(makespan / ideal).toFixed(2)}）`);
  line("吞吐", `${((N / makespan) * 60_000).toFixed(1)} 个排查 / 分钟`);
  check(makespan / ideal < 1.3, `调度额外损耗小于 30%`);

  await rateLimit();
}

// 限流：等到新的一分钟开头，用同一个 IP 并发登录"上限 + 10"次，每次带不同的伪造 X-Forwarded-For
async function rateLimit() {
  const gw = docker("ps", "-q", "--filter", `name=${PROJECT}-gateway`).split("\n")[0];
  const limit = Number(docker("inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", gw).match(/^RATE_LIMIT_PER_MIN=(\d+)/m)?.[1] ?? 10);
  const wait = 60_000 - (Date.now() % 60_000) + 500;
  console.log(`\n== 按 IP 限流：等 ${sec(wait)} 到下一分钟开头，并发登录 ${limit + 10} 次（每分钟上限 ${limit}），每次伪造不同的 X-Forwarded-For ==`);
  await sleep(wait);
  const rs = await Promise.all(
    Array.from({ length: limit + 10 }, (_, i) => call("POST", "/auth/login", { code: CODE }, { "x-forwarded-for": `203.0.113.${i % 250}` })),
  );
  const ok = rs.filter((r) => r.status === 200).length;
  const limited = rs.filter((r) => r.status === 429).length;
  check(ok === limit && limited === 10, `放行 ${ok} 次、拒绝 ${limited} 次（429：${rs.find((r) => r.status === 429)?.json.message ?? "-"}）`);
}

// 底座侧计数器：agent-adapter 只读账号执行的 SQL 数、ES 查询数、底座 Redis 处理的命令数
function baseCounters() {
  const mysql = Number(
    execFileSync("docker", ["exec", "-e", `MYSQL_PWD=${MYSQL_PWD}`, `${PROJECT}-mysql-1`, "mysql", "-uroot", "-N", "-e",
      "select coalesce(sum(count_star),0) from performance_schema.events_statements_summary_by_user_by_event_name where user = 'agent_ro'"], { encoding: "utf8" }).trim(),
  );
  const es = JSON.parse(docker("exec", `${PROJECT}-elasticsearch-1`, "curl", "-s", "localhost:9200/_nodes/stats/indices/search"));
  const esQueries = Object.values(es.nodes).reduce((a, n) => a + n.indices.search.query_total, 0);
  const redis = Number(docker("exec", `${PROJECT}-base-redis-1`, "redis-cli", "info", "stats").match(/total_commands_processed:(\d+)/)[1]);
  return { mysql, es: esQueries, redis, at: Date.now() };
}
const diff = (a, b) => ({ mysql: b.mysql - a.mysql, es: b.es - a.es, redis: b.redis - a.redis, ms: b.at - a.at });

async function real() {
  console.log(`\n== 真实模型 + 真实底座：${N} 个排查并发 ==`);
  const status = await must("GET", "/base/status");
  if (!status.configured || !status.health?.injectEnabled) throw new Error("需要真实底座叠加层，且 agent-adapter 打开注入器");
  // F1 注入完就恢复，连着注入几个；最后注入 F2，它把 Redis 库存改成 0 并一直保持到下一次注入。
  // 这样 F1 工单排查时还有一个全局的库存故障同时存在：它们必须仍然定位到自己的 S7，而不是被带到 S5
  const plan = ["F1", "F1", "F1", "F2"];
  const tickets = [];
  for (const s of plan) {
    tickets.push(await must("POST", "/base/inject", { scenario: s }));
    process.stdout.write(`  已注入 ${s}\n`);
  }
  while (tickets.length < N) tickets.push(tickets[tickets.length % plan.length]);

  // 空闲基线：底座自己的后台活动（定时任务、日志索引不算在只读账号上，但 Redis 会有）
  await sleep(3000);
  const idle0 = baseCounters();
  await sleep(10_000);
  const idle1 = baseCounters();
  const idle = diff(idle0, idle1);

  const tag = `cap-real-${Date.now()}`;
  const before = baseCounters();
  const submitted = await Promise.all(
    tickets.slice(0, N).map((t, i) => must("POST", "/runs", { agent: "rca", idempotencyKey: `${tag}-${i}`, input: { ticketText: t.ticketText, reportedAt: t.reportedAt } }).then((r) => ({ runId: r.runId, t }))),
  );
  const ids = submitted.map((s) => s.runId);
  await waitAll(ids, 10 * 60_000);
  const after = baseCounters();
  const load = diff(before, after);
  const idleRedis = (idle.redis / idle.ms) * load.ms;

  const ts = timings(ids);
  const expectedOf = Object.fromEntries(submitted.map((s) => [s.runId, s.t.expected]));
  const list = ids.map((id) => `'${id}'`).join(",");
  const tools = Number(sql(`select count(*) from tool_invocation where run_id in (${list})`));
  const usage = sqlRows(`select model, count(*), sum(prompt_tokens), sum(completion_tokens), sum(cost_usd) from model_usage where run_id in (${list}) group by model`);
  const calls = usage.reduce((a, u) => a + Number(u[1]), 0);
  const tokIn = usage.reduce((a, u) => a + Number(u[2]), 0);
  const tokOut = usage.reduce((a, u) => a + Number(u[3]), 0);
  const cny = usage.reduce((a, [m, , i, o]) => a + ((PRICE_CNY[m]?.[0] ?? 0) * Number(i) + (PRICE_CNY[m]?.[1] ?? 0) * Number(o)) / 1e6, 0);
  const correct = ts.filter((t) => hit(t, expectedOf[t.runId])).length;
  const execAvg = ts.reduce((a, t) => a + t.exec, 0) / ts.length;
  const { slots } = workerSlots();

  check(ts.every((t) => t.status === "DONE"), `${ts.filter((t) => t.status === "DONE").length}/${N} 个排查跑完`);
  console.log(`  结论正确 ${correct}/${N}（${ts.map((t) => `${t.verdict}${t.stage ? ` ${t.stage}/${t.code}` : ""}`).join("、")}）`);
  console.log("  指标：");
  line("单次执行 P50 / 最大", `${sec(pct(ts.map((t) => t.exec), 50))} / ${sec(Math.max(...ts.map((t) => t.exec)))}`);
  line("每次排查调用工具", `${(tools / N).toFixed(1)} 次（每次都是对底座的一次只读查询）`);
  line("每次排查对底座", `SQL ${(load.mysql / N).toFixed(0)} 条 · ES 查询 ${(load.es / N).toFixed(1)} 次 · Redis 命令约 ${Math.max(0, (load.redis - idleRedis) / N).toFixed(0)} 条（已扣掉空闲时底座自己的 ${(idle.redis / (idle.ms / 1000)).toFixed(1)} 条/秒）`);
  const perSec = (x) => ((x / N) * slots) / (execAvg / 1000);
  line(`${slots} 个槽全满时对底座`, `SQL 约 ${perSec(load.mysql).toFixed(0)} 条/秒 · ES 约 ${perSec(load.es).toFixed(1)} 次/秒 · Redis 约 ${perSec(Math.max(0, load.redis - idleRedis)).toFixed(0)} 条/秒`);
  line("每次排查模型调用", `${(calls / N).toFixed(1)} 次 · 输入 ${Math.round(tokIn / N)} / 输出 ${Math.round(tokOut / N)} Token`);
  line("每次排查花费", `约 ${(cny / N).toFixed(4)} 元（${usage.map(([m, c]) => `${m} ${c} 次`).join("，")}）`);
  check(usage.length > 0, `模型调用都记进了账本（${usage.length > 1 ? "有调用切到了备用模型" : "没有切备用模型"}）`);

  await must("POST", "/base/reset");
  console.log("  底座已恢复");
}

if (CODE) await must("POST", "/auth/login", { code: CODE });
if (MODE === "mock") await mock();
else if (MODE === "real") await real();
else throw new Error(`未知阶段 ${MODE}，可选 mock / real`);
console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
