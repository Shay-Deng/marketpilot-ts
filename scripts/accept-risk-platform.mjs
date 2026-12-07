#!/usr/bin/env node
// 风控中台 mock 与行为剧本验收（plan-phase2.md M12）：
//   每个剧本 R1–R5 都在底座上真实抽奖，生成后"从中台系统中读取风控结果"能按 seq 增量拉到它写的全部变更（连续、不漏不重）；
//   剧本各自的特征数据齐全（团伙、拉新计划与注册归因、配置漏洞的中奖差异、只有网络标签的误标）；
//   撤销、过期也是一条变更，version 加一，画像不删
// 用法：node scripts/accept-risk-platform.mjs [gateway 地址] [员工码]
//   本机叠加层：node scripts/accept-risk-platform.mjs http://127-0-0-1.sslip.io:8080/api <员工码>
// 前提：agent-adapter 打开注入器，库里执行过 scripts/apply-agent-schema.sh

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const CODE = process.argv[3] ?? "";
let cookie = "";
let failed = 0;
const ok = (m) => console.log(`✅ ${m}`);
const bad = (m) => {
  failed++;
  console.log(`❌ ${m}`);
};
const check = (cond, good, wrong) => (cond ? ok(good) : bad(wrong ?? good));

async function call(method, path, body, allow = []) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(180_000),
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const json = await res.json().catch(() => ({}));
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${path} → ${res.status} ${json.message ?? ""}`);
  return Array.isArray(json) ? json : { status: res.status, ...json };
}

// 按 seq 增量拉到最新，返回拉到的变更和新游标
async function pull(since) {
  const got = [];
  let cursor = since;
  for (let i = 0; i < 50; i++) {
    const page = await call("GET", `/risk/changes?sinceSeq=${cursor}&limit=50`);
    got.push(...page.changes);
    cursor = page.nextSeq;
    if (page.changes.length === 0 || cursor >= page.latestSeq) break;
  }
  return { got, cursor };
}

const contiguous = (changes, from) => changes.every((c, i) => c.seq === from + i);
const rate = (a, b) => (b === 0 ? 0 : a / b);
const hour = (ms) => new Date(Date.now() + ms).toISOString().replace(/\.\d+Z$/, "Z");

try {
  if (CODE) await call("POST", "/auth/login", { code: CODE });
  const st = await call("GET", "/risk/status");
  if (!st.configured || st.latestSeq === undefined) throw new Error(`风控中台不可用：${st.error ?? "没有配置真实底座"}`);
  let cursor = st.latestSeq;
  const results = {};

  for (const s of ["R1", "R2", "R3", "R4", "R5"]) {
    const t0 = Date.now();
    const r = await call("POST", "/risk/inject", { scenario: s });
    results[s] = r;
    const n = r.notes ?? {};
    const d = n.draws ?? {};
    const { got, cursor: next } = await pull(cursor);
    const seq = n.changeSeq ?? {};
    check(
      got.length > 0 && seq.from === cursor + 1 && seq.to === next && contiguous(got, cursor + 1),
      `${s}「${r.title}」${((Date.now() - t0) / 1000).toFixed(0)} 秒：真实抽奖 ${d.total} 次；按 seq 增量拉到 ${got.length} 条变更（${seq.from}～${seq.to}），连续不漏`,
      `${s} 增量拉取不对：游标 ${cursor}，剧本报 ${JSON.stringify(seq)}，拉到 ${got.map((c) => c.seq).join(",")}`,
    );
    check(d.total > 0 && d.batchDraws > 0, `${s} 本批账号在底座上真实抽了 ${d.batchDraws} 次`, `${s} 没有真实抽奖：${JSON.stringify(d)}`);
    cursor = next;

    if (s === "R1") {
      const gang = await call("GET", `/risk/gangs/${n.gangId}`);
      const labeled = got.filter((c) => c.subjectType === "ACCOUNT" && n.batch.includes(c.subjectValue));
      check(
        gang.size >= labeled.length && labeled.length === n.labeled && n.missed.length === n.batch.length - n.labeled,
        `R1 团伙 ${n.gangId} 规模 ${gang.size}、共用设备 ${gang.sharedDevices} 台；本批 ${n.batch.length} 个中台标出 ${labeled.length} 个、漏标 ${n.missed.length} 个`,
      );
      const fp = await call("GET", `/risk/profiles?subjectValue=${n.falsePositives[0]}`);
      check(fp.riskLevel === "MEDIUM_HIGH" && !fp.gangId, `R1 误标的正常用户 ${fp.subjectValue}：${fp.riskLabels.join(" ")}，没有团伙`);
      const missed = await call("GET", `/risk/profiles?subjectValue=${n.missed[0]}`, undefined, [404]);
      check(missed.status === 404, "R1 漏标的账号在中台查不到画像");
    }
    if (s === "R2" || s === "R3") {
      const plans = await call("GET", `/risk/acquisition/plans?activityId=${r.activityId}&from=${hour(-3600_000)}&to=${hour(3600_000)}`);
      const regs = await call("POST", "/risk/acquisition/registrations", { userIds: n.batch });
      const devices = new Set(regs.map((x) => x.deviceId)).size;
      const sms = regs.filter((x) => x.phoneKind !== "CARRIER").length;
      const used = regs.filter((x) => x.activeDays7d > 0).length;
      check(
        plans.some((p) => p.planId === n.planId) && regs.length === n.batch.length && regs.every((x) => x.planId === n.planId),
        `${s} 增长系统：计划 ${n.planId} 能查到，${regs.length} 个新号都归因到它；设备 ${devices} 台、接码 / 虚拟号 ${sms} 个、注册后有使用 ${used} 个`,
      );
      if (s === "R2") check(devices === regs.length && sms === 0, "R2 一人一机、全是运营商号码");
      else check(devices <= 3 && sms >= regs.length / 2 && used === 0, "R3 设备高度重合、接码号过半、注册后不用");
    }
    if (s === "R4") {
      const batchRate = rate(d.batchHighValue, d.batchDraws);
      const otherRate = rate(d.highValue - d.batchHighValue, d.total - d.batchDraws);
      check(
        Boolean(n.change) && batchRate > otherRate,
        `R4 ${n.change}；风险账号高价值中奖率 ${(batchRate * 100).toFixed(1)}%，其余用户 ${(otherRate * 100).toFixed(1)}%`,
        `R4 风险账号没有显著偏高：${(batchRate * 100).toFixed(1)}% vs ${(otherRate * 100).toFixed(1)}%`,
      );
    }
    if (s === "R5") {
      const mine = got.filter((c) => n.batch.includes(c.subjectValue));
      check(
        mine.length === n.labeled && mine.every((c) => c.riskLevel === "MEDIUM_HIGH" && c.riskLabels.every((l) => l.startsWith("NETWORK."))),
        `R5 新策略版本 ${n.strategyVersion} 把 ${mine.length} 个正常用户标成中高风险，全部只有网络类标签`,
      );
    }
  }

  // 撤销、过期也是一条变更
  const r1 = results.R1.notes;
  const [a, b] = r1.batch.filter((u) => !r1.missed.includes(u));
  const before = await call("GET", `/risk/profiles?subjectValue=${a}`);
  const rv = await call("POST", "/risk/mock/revoke", { subjectValue: a });
  const ex = await call("POST", "/risk/mock/expire", { subjectValue: b });
  const { got, cursor: next } = await pull(cursor);
  const ra = got.find((c) => c.subjectValue === a);
  const eb = got.find((c) => c.subjectValue === b);
  check(
    got.length === 2 && ra?.op === "REVOKE" && ra.seq === rv.seq && ra.version === before.version + 1 && eb?.op === "EXPIRE" && eb.seq === ex.seq,
    `撤销、过期各是一条变更（seq ${rv.seq}、${ex.seq}），version 加一；游标 ${cursor} → ${next}`,
    `撤销 / 过期的变更不对：${JSON.stringify(got)}`,
  );
  const after = await call("GET", `/risk/profiles?subjectValue=${a}`);
  check(after.status === "REVOKED" && after.riskLabels.length > 0, "撤销后画像还在（status = REVOKED），留作审计");
} catch (err) {
  bad(err instanceof Error ? err.message : String(err));
}

if (failed) {
  console.log(`\n风控中台验收没通过（${failed} 项）`);
  process.exit(1);
}
console.log("\n风控中台验收全部通过");
