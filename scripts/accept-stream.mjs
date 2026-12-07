#!/usr/bin/env node
// 实时指标流水线验收（plan-phase2.md M13）：
//   1. 两个消费者都健康，风险名单已同步
//   2. 真实抽奖：抽奖页抽一次，10 秒内 Redis 指标变化（从中奖记录落库到进 Redis 的时间）
//   3. 回放对拍：跑一个行为剧本（R1，约 80 次真实抽奖），按中奖记录表重算 (10 秒桶, 奖品) 的次数和成本，和 Redis 逐格比对，100% 一致
//   4. 杀消费者：直灌压测消息时 SIGKILL 一个消费者，不丢消息；重投造成的重复不超过一个批次
// 用法：node scripts/accept-stream.mjs <主站地址> <员工码>
//   本机：node scripts/accept-stream.mjs http://127-0-0-1.sslip.io:8080 <员工码>
// 前提：本机生产编排叠加了 docker-compose.stream.yml；需要在部署机上运行（docker exec 查库、查 Redis、发信号）
import { execFileSync, spawn } from "node:child_process";

const MAIN = (process.argv[2] ?? "").replace(/\/+$/, "");
const CODE = process.argv[3] ?? "";
if (!MAIN || !CODE) {
  console.error("用法：node scripts/accept-stream.mjs <主站地址> <员工码>");
  process.exit(2);
}
const MYSQL_PWD = process.env.BASE_MYSQL_ROOT_PASSWORD ?? "123456";
let failed = 0;
const ok = (m) => console.log(`✅ ${m}`);
const bad = (m) => {
  failed++;
  console.log(`❌ ${m}`);
};
const check = (cond, good, wrong) => (cond ? ok(good) : bad(wrong ?? good));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });

const consumers = () =>
  sh("docker", ["ps", "--filter", "name=marketpilot-stream-", "--filter", "status=running", "--format", "{{.Names}}"])
    .split("\n")
    .filter((n) => /^marketpilot-stream-\d+$/.test(n));
const metricsOf = (name) =>
  JSON.parse(sh("docker", ["exec", name, "node", "-e", "fetch('http://127.0.0.1:3002/metrics.json').then(r=>r.text()).then(t=>process.stdout.write(t))"]));

// Redis 里某个活动全部 10 秒桶：[{bucket, awardId, d, c, r}]
const CELLS_LUA = `local out={} for _,k in ipairs(redis.call('keys', ARGV[1])) do local b=string.match(k, ':b10:(%d+)$') local h=redis.call('hgetall',k) for i=1,#h,2 do table.insert(out, b..'|'..h[i]..'|'..h[i+1]) end end return out`;
function redisCells(activityId) {
  const out = sh("docker", ["exec", "marketpilot-redis-1", "redis-cli", "--raw", "EVAL", CELLS_LUA, "0", `mp:act:{${activityId}}:b10:*`]);
  const cells = new Map();
  for (const line of out.split("\n").filter(Boolean)) {
    const [b, field, v] = line.split("|");
    const [awardId, kind] = field.split(":");
    const key = `${b}|${awardId}`;
    const c = cells.get(key) ?? { d: 0, c: 0, r: 0 };
    c[kind] += Number(v);
    cells.set(key, c);
  }
  return cells;
}
const redisTotal = (activityId, fromBucket = 0) => [...redisCells(activityId)].filter(([k]) => Number(k.split("|")[0]) >= fromBucket).reduce((s, [, c]) => s + c.d, 0);

// 中奖记录表（两个分库 × 4 张分表）里某个活动在某个时刻之后的记录：[{awardId, atMs}]
const pad = (n) => String(n).padStart(2, "0");
const baseTime = (ms) => {
  const d = new Date(ms + 8 * 3_600_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};
function dbRows(activityId, fromMs, toMs) {
  const parts = [];
  for (const db of ["big_market_01", "big_market_02"])
    for (const t of ["000", "001", "002", "003"])
      parts.push(
        `select award_id, date_format(award_time, '%Y-%m-%d %H:%i:%s') from ${db}.user_award_record_${t} where activity_id = ${Number(activityId)} and award_time >= '${baseTime(fromMs)}' and award_time < '${baseTime(toMs)}'`,
      );
  const out = sh("docker", ["exec", "-e", `MYSQL_PWD=${MYSQL_PWD}`, "marketpilot-mysql-1", "mysql", "-uroot", "-N", "-B", "-e", parts.join(" union all ")]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [a, t] = l.split("\t");
      return { awardId: Number(a), atMs: Date.parse(`${t.replace(" ", "T")}+08:00`) };
    });
}

async function adapterProfile(activityId) {
  const out = sh("docker", [
    "exec",
    "marketpilot-agent-adapter-1",
    "sh",
    "-c",
    `curl -s -H "X-Agent-Token: $AGENT_ADAPTER_TOKEN" http://localhost:8099/agent/v1/stream/activity-profile/${activityId}`,
  ]);
  return JSON.parse(out);
}

// 登录拿 cookie，调 gateway
let cookie = "";
async function api(method, path, body) {
  const res = await fetch(`${MAIN}/api${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(180_000),
  });
  const sc = res.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${json.message ?? ""}`);
  return json;
}

try {
  // 1. 健康
  const names = consumers();
  const ms = names.map(metricsOf);
  check(
    names.length >= 2 && ms.every((m) => m.riskList && m.riskList.size > 0),
    `${names.length} 个消费者在跑，本地风险名单 ${ms.map((m) => m.riskList?.size).join(" / ")} 个账号（seq ${ms.map((m) => m.riskList?.seq).join(" / ")}）`,
    `消费者不够或风险名单没同步：${JSON.stringify(ms.map((m) => ({ owner: m.owner, riskList: m.riskList })))}`,
  );

  // 2. 抽奖页抽一次：从中奖记录落库到进 Redis
  const t0 = Date.now();
  const fromBucket = Math.floor(t0 / 10_000) * 10_000;
  const before = redisTotal("100301", fromBucket);
  // 种子活动走抽奖页的默认流程（兑换 sku 9014 再抽）；这里只需要它抽的那一次，后面的反馈步骤不等
  const smoke = spawn("node", ["scripts/raffle-smoke.mjs", MAIN, CODE], { stdio: "ignore" });
  let dbAt = 0;
  let redisAt = 0;
  // 每轮先查 Redis 再查库：同一轮里两边都看到，说明延迟不超过一轮轮询的时长
  let round = 0;
  for (let i = 0; i < 300 && !(dbAt && redisAt); i++) {
    const s0 = Date.now();
    if (!redisAt && redisTotal("100301", fromBucket) > before) redisAt = Date.now();
    if (!dbAt && dbRows("100301", t0 - 1000, Date.now() + 60_000).length > 0) dbAt = Date.now();
    round = Math.max(round, Date.now() - s0);
    await sleep(200);
  }
  smoke.kill();
  const lag = Math.max(0, redisAt - dbAt);
  check(
    dbAt > 0 && redisAt > 0 && lag <= 10_000,
    `抽奖页抽一次：中奖记录落库后 ${lag > 0 ? `${(lag / 1000).toFixed(1)} 秒内` : `不超过一轮轮询（约 ${((round + 200) / 1000).toFixed(1)} 秒）`}进 Redis（要求 ≤ 10 秒）`,
    `抽奖没进 Redis（落库 ${dbAt}，进 Redis ${redisAt}）`,
  );

  // 3. 回放对拍：跑 R1，按中奖记录表重算，逐格比对
  await api("POST", "/auth/login", { code: CODE });
  const r1From = Math.floor(Date.now() / 10_000) * 10_000;
  const r1 = await api("POST", "/risk/inject", { scenario: "R1" });
  // 等流水线追上：最后一次抽奖后再等 8 秒
  await sleep(8_000);
  const r1To = Math.floor((Date.now() - 3_000) / 10_000) * 10_000;
  const profile = await adapterProfile("100301");
  const cost = new Map(profile.awards.map((a) => [a.awardId, Math.round((a.costMinFen + a.costMaxFen) / 2)]));
  const expect = new Map();
  for (const row of dbRows("100301", r1From, r1To)) {
    const key = `${Math.floor(row.atMs / 10_000) * 10_000}|${row.awardId}`;
    const c = expect.get(key) ?? { d: 0, c: 0 };
    c.d++;
    c.c += cost.get(row.awardId) ?? 0;
    expect.set(key, c);
  }
  const got = new Map([...redisCells("100301")].filter(([k]) => {
    const b = Number(k.split("|")[0]);
    return b >= r1From && b < r1To;
  }));
  const keysAll = new Set([...expect.keys(), ...got.keys()]);
  const diff = [...keysAll].filter((k) => (expect.get(k)?.d ?? 0) !== (got.get(k)?.d ?? 0) || (expect.get(k)?.c ?? 0) !== (got.get(k)?.c ?? 0));
  const draws = [...expect.values()].reduce((s, c) => s + c.d, 0);
  const riskDraws = [...got.values()].reduce((s, c) => s + c.r, 0);
  check(
    draws > 0 && diff.length === 0,
    `回放对拍（R1，${keysAll.size} 个 (10 秒桶, 奖品) 格子、${draws} 次抽奖）：次数和成本与中奖记录表 100% 一致；其中风险账号抽中 ${riskDraws} 次（R1 本批 ${r1.notes?.batch?.length} 个号，中台标出 ${r1.notes?.labeled} 个）`,
    `回放对拍不一致 ${diff.length} 格：${diff.slice(0, 5).map((k) => `${k} 期望 ${JSON.stringify(expect.get(k))} 实际 ${JSON.stringify(got.get(k))}`).join("；")}`,
  );

  // 4. 杀消费者：直灌 30000 条，发到一半 SIGKILL 一个消费者
  const activity = `99${String(Math.floor(Math.random() * 9000) + 1000)}`;
  const N = 30_000;
  const [keep, victim] = consumers();
  const gen = spawn("docker", ["exec", keep, "node", "--import", "tsx", "apps/stream/src/tools/loadgen.ts", "--messages", String(N), "--rows", "1", "--rate", "3000", "--activity", activity], { stdio: ["ignore", "pipe", "inherit"] });
  let genOut = "";
  gen.stdout.on("data", (d) => (genOut += d));
  await sleep(5_000);
  const victimBefore = metricsOf(victim);
  sh("docker", ["kill", "-s", "SIGKILL", victim]);
  ok(`压测消息发送中 SIGKILL ${victim}（它此前已确认 ${victimBefore.acked} 条）`);
  await new Promise((r) => gen.on("close", r));
  const sent = JSON.parse(genOut.trim().split("\n").pop()).messages;
  // 被杀的消费者没确认的消息要等不可见时间（30 秒）到期才重投，由剩下的消费者接手
  let total = 0;
  let stableSince = Date.now();
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await sleep(2_000);
    const t = redisTotal(activity);
    if (t !== total) {
      total = t;
      stableSince = Date.now();
    } else if (total >= sent && Date.now() - stableSince > 40_000) break;
  }
  const dup = total - sent;
  check(total >= sent, `杀掉一个消费者后不丢消息：发出 ${sent} 条，Redis 计到 ${total} 次`, `丢了消息：发出 ${sent} 条，Redis 只计到 ${total} 次`);
  check(dup <= 20_000, `重投造成的重复 ${dup} 次，不超过一个批次（每批最多 2 万条）`, `重复 ${dup} 次，超过一个批次`);
} catch (err) {
  bad(err instanceof Error ? err.message : String(err));
} finally {
  // 被杀的消费者拉起来
  for (const n of sh("docker", ["ps", "-a", "--filter", "name=marketpilot-stream-", "--filter", "status=exited", "--format", "{{.Names}}"]).split("\n").filter(Boolean)) {
    sh("docker", ["start", n]);
  }
}

if (failed) {
  console.log(`\n流水线验收没通过（${failed} 项）`);
  process.exit(1);
}
console.log("\n流水线验收全部通过");
