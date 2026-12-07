#!/usr/bin/env node
// 风控研判验收（plan-phase2.md M16）：
//   R3 地推刷量：名单和拉新计划有交集 → 第一人签字后还差会签 → 非计划负责人会签被拒 → 计划负责人会签后执行 → 撤销
//   R1 团伙换号：剧本在底座上真实抽奖 → 研判（worker 真实模型）判 GANG_REENTRY、带名单处置
//     → 发起人自批被拒 → 审批人勾掉 1 个号后批准 → 命令网关写风险名单和策略黑名单
//     → 名单里的号真实抽一次只拿到黑名单的兜底奖，勾掉的号不在黑名单里
//     → 注入 F6（改黑名单）后名单成员还在 → 撤销 → 黑名单恢复、名单记录变 REVOKED
//   告警自动触发：剧本之后流水线告警是否自动起了研判（同一活动 10 分钟冷却，只提示不判失败）
// 用法：node scripts/accept-risk.mjs [gateway 地址] [员工码]
//   本机叠加层：node scripts/accept-risk.mjs http://127-0-0-1.sslip.io:8080/api <员工码>
// 前提：agent-adapter 打开注入器，库里执行过 scripts/apply-agent-schema.sh；worker 配了真实模型

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const CODE = process.argv[3] ?? "";
let cookie = "";
let failed = 0;
const ok = (m) => console.log(`✅ ${m}`);
const bad = (m) => {
  failed++;
  console.log(`❌ ${m}`);
};
const info = (m) => console.log(`ℹ️  ${m}`);
const check = (cond, good, wrong) => (cond ? ok(good) : bad(wrong ?? good));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  return Array.isArray(json) ? json : { httpStatus: res.status, ...json };
}

// 跑剧本，手动发起研判，等到结束
async function scenarioAndJudge(id) {
  // 先等 15 秒：上一次验收的验证抽奖是真实抽奖，别让它落进这次剧本的时间窗（窗口从剧本开始前 10 秒算）
  await sleep(15_000);
  const t0 = Date.now();
  const inj = await call("POST", "/risk/inject", { scenario: id });
  const end = Date.parse(inj.reportedAt);
  const from = new Date(end - (Date.now() - t0) - 10_000).toISOString();
  const to = new Date(end + 30_000).toISOString();
  ok(`${id} 剧本执行完：活动 ${inj.activityId}，批次 ${inj.notes.batch?.length ?? 0} 个号，${((Date.now() - t0) / 1000).toFixed(0)} 秒`);
  const started = Date.now();
  const { runId } = await call("POST", "/risk/judge/runs", { activityId: inj.activityId, from, to, note: `验收 ${id}`, initiator: "验收发起人", idempotencyKey: `accept-risk-${id}-${t0}` });
  let d;
  for (let i = 0; i < 120; i++) {
    await sleep(3000);
    d = await call("GET", `/risk/judge/runs/${runId}`);
    if (["DONE", "FAILED", "CANCELLED"].includes(d.status)) break;
  }
  return { inj, runId, d, t0, seconds: (Date.now() - started) / 1000 };
}

const probe = (userId) => call("POST", "/risk/judge/probe-draw", { userId });

try {
  if (CODE) await call("POST", "/auth/login", { code: CODE });
  const status = await call("GET", "/risk/status");
  if (!status.configured) throw new Error("gateway 没有接真实底座（AGENT_ADAPTER_URL）");

  // ---------- R3 会签（先跑：R1 的验证抽奖是真实抽奖，会落进紧接着的剧本的时间窗） ----------
  const r3 = await scenarioAndJudge("R3");
  const b3 = r3.d?.brief;
  check(b3?.verdict === "ACQUISITION_FRAUD", `R3 研判结论 ACQUISITION_FRAUD（${r3.seconds.toFixed(0)} 秒）`, `R3 研判结论是 ${b3?.verdict ?? r3.d?.status}`);
  const add3 = b3?.actions?.find((a) => a.type === "ADD_TO_RISK_LIST");
  if (add3) {
    check(add3.requiredApprovals === 2 && add3.coSigner, `名单和拉新计划有交集，需要计划负责人「${add3.coSigner}」会签`);
    const u3 = `/risk/judge/runs/${r3.runId}/actions/${add3.actionId}`;
    const s1 = await call("POST", `${u3}/approve`, { approver: "验收审批人" });
    check(s1.httpStatus === 202 && s1.status === "PARTIAL", "第一人签字后等会签，还没执行");
    const s2 = await call("POST", `${u3}/approve`, { approver: "路过的运营" }, [403]);
    check(s2.httpStatus === 403, "不是计划负责人的第二人会签被拒");
    const s3 = await call("POST", `${u3}/approve`, { approver: add3.coSigner }, [409]);
    check(s3.httpStatus === 200, `计划负责人会签后执行：${s3.status} ${s3.message ?? ""}`, `会签执行失败：${s3.message}`);
    if (s3.httpStatus === 200) {
      const r = await call("POST", `${u3}/revoke`, { approver: "验收审批人", reason: "验收撤销" }, [409]);
      check(r.httpStatus === 200, "R3 名单撤销");
    }
  } else bad("R3 没有生成名单处置");

  // ---------- R1 ----------
  const r1 = await scenarioAndJudge("R1");
  const brief = r1.d?.brief;
  check(brief?.verdict === "GANG_REENTRY", `R1 研判结论 GANG_REENTRY（${r1.seconds.toFixed(0)} 秒，置信度 ${brief?.confidence}，${brief?.urgency}）`, `R1 研判结论是 ${brief?.verdict ?? r1.d?.status}${r1.d?.error ? `：${r1.d.error}` : ""}`);
  check(brief?.validation?.passed === true, "结论引用的证据都在证据库里，校验通过", `校验没过：${brief?.validation?.issues?.join("；")}`);
  const add = brief?.actions?.find((a) => a.type === "ADD_TO_RISK_LIST");
  if (!add) throw new Error("R1 没有生成名单处置");
  const batch = r1.inj.notes.batch ?? [];
  const wrong = add.members.filter((u) => !batch.includes(u));
  check(wrong.length === 0, `名单处置 ${add.members.length} 个号，全在剧本造的那批里`, `名单里有 ${wrong.length} 个不该处置的号：${wrong.slice(0, 5).join("、")}`);
  check(!add.members.includes(r1.inj.notes.falsePositives?.[0]), "中台误标的正常老用户没进名单");

  const base = `/risk/judge/runs/${r1.runId}/actions/${add.actionId}`;
  const self = await call("POST", `${base}/approve`, { approver: "验收发起人" }, [403]);
  check(self.httpStatus === 403, "发起人自批被拒（403）");
  const [excluded, ...kept] = [...add.members].sort();
  const appr = await call("POST", `${base}/approve`, { approver: "验收审批人", exclude: [excluded] }, [409]);
  check(appr.httpStatus === 200 && ["DONE", "ALREADY_DONE"].includes(appr.status), `批准（勾掉 ${excluded}）：命令网关 ${appr.status} ${appr.message ?? ""}`, `批准失败：${appr.message}`);

  const active = await call("GET", `/risk/judge/actions?activityId=${r1.inj.activityId}&activeOnly=true`);
  const mine = active.filter((a) => a.actionId === add.actionId).map((a) => a.userId);
  check(mine.length === kept.length && !mine.includes(excluded), `风险名单里 ${mine.length} 个 ACTIVE，勾掉的号不在`, `风险名单 ${mine.length} 个（期望 ${kept.length}）`);
  const snap = active.find((a) => a.actionId === add.actionId)?.snapshot ?? {};
  check(snap.version !== undefined || snap.profile !== undefined, "处置记录带画像快照（version / 等级 / 标签）");

  const p1 = await probe(kept[0]);
  check(p1.listed && String(p1.awardId) === String(p1.blacklistAward), `名单里的 ${kept[0]} 真实抽一次：${p1.awardTitle}（奖品 ${p1.awardId}，黑名单兜底奖 ${p1.blacklistAward}）`, `名单里的号抽到 ${p1.awardId}（${p1.awardTitle}），黑名单兜底奖 ${p1.blacklistAward}，在黑名单里：${p1.listed}`);
  const p2 = await probe(excluded);
  check(!p2.listed, `勾掉的 ${excluded} 不在策略黑名单里`);

  // F6 改黑名单不能把研判处置的号冲掉
  await call("POST", "/base/inject", { scenario: "F6" });
  const p3 = await probe(kept[1] ?? kept[0]);
  check(p3.listed, "注入 F6（改黑名单）后，研判处置的号还在黑名单里");

  const rev = await call("POST", `${base}/revoke`, { approver: "验收审批人", reason: "验收撤销" }, [409]);
  check(rev.httpStatus === 200, `撤销：命令网关 ${rev.status} ${rev.message ?? ""}`, `撤销失败：${rev.message}`);
  const p4 = await probe(kept[0]);
  check(!p4.listed, `撤销后 ${kept[0]} 不在策略黑名单里，抽到 ${p4.awardTitle}`);
  const after = await call("GET", `/risk/judge/actions?activityId=${r1.inj.activityId}&activeOnly=false`);
  const states = new Set(after.filter((a) => a.actionId === add.actionId).map((a) => a.status));
  check(states.size === 1 && states.has("REVOKED"), "处置记录全部变 REVOKED（记录不删）");
  const detail = await call("GET", `/risk/judge/runs/${r1.runId}`);
  check(detail.brief.actions.find((a) => a.actionId === add.actionId)?.state.status === "REVOKED", "研判详情里处置状态是已撤销");

  // 自动触发：剧本之后有没有告警起的研判（只提示）
  const runs = await call("GET", "/risk/judge/runs");
  const auto = runs.find((r) => r.source === "alert" && r.activityId === r1.inj.activityId && Date.parse(r.createdAt) >= r1.t0);
  if (auto) ok(`流水线告警自动起了研判 ${auto.runId}（${auto.verdict ?? auto.status}）`);
  else info("这次没看到告警自动起的研判（同一活动 10 分钟冷却内，或流水线没开）");
} catch (err) {
  bad(String(err instanceof Error ? err.message : err));
}

console.log(failed ? `\n${failed} 项没通过` : "\n风控研判验收全部通过");
process.exit(failed ? 1 : 0);
