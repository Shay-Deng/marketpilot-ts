import { FakeReadPort, loadOntologyYaml } from "@marketpilot/adapter-fake";
import { compileRcaGraph, MockModel, runRca } from "@marketpilot/agents-rca";
import type { GroupKind, RcaReport } from "@marketpilot/contracts";
import { BreakerRegistry, createReadPortTools, InMemoryEvidenceStore, InMemoryInvocationLog, InMemoryResultStore, ToolRegistry } from "@marketpilot/harness";
import { loadOntology } from "@marketpilot/operators";
import { type FakeDataset, generateDataset } from "@marketpilot/simulator";
import { BurstWatcher, IncidentEngine, MemoryIncidentStore, MemoryTicketCounter, type StartRcaRequest, triageTicket } from "@marketpilot/triage";

// 归并评测（design.md §工单分诊与归并评测集 "归并评测剧本"）
//   仿真底座注入 F1（发奖消费者下线）；卡住的用户在几分钟内集中提交工单，同时混入次数锁兜底（F3）、
//   黑名单接管（F6）、没有断点的用户，以及规则问题、无关工单，总人数超过 200
//   标准答案来自生成器的事实（哪一笔卡住、哪一笔走了次数锁、谁在黑名单），不来自断点算子，避免自己验自己
//   门禁：
//     分组正确率 100%：每个人分到和标准答案同类（类型 + 错误码）的组；同一类的人在同一组，不同类不同组
//     补发覆盖 100%：F1 卡住的每个人都生成了补发（订单号、奖品号和卡住的那一笔一致）；误补 0
//     不归并的标签（规则看不懂、无关）挂进 incident 的 0 个
//     突发告警：第一张工单后 5 分钟内告警
//     模型排查次数 = 有断点的组数（每组一个代表）+ 无断点的人数（逐人单独排查，不共用结论）
//     无断点、链路正常的人都得到正常答复；时间窗里没有抽奖的人请他在那次抽奖上反馈，不排查

type Cohort = "F1" | "QUOTA" | "BLACKLIST" | "NONE";

interface Complaint {
  userId: string;
  cohort: Cohort;
  content: string;
  drawAt: string;
  drawAwardId: string;
  // 标准答案
  kind: GroupKind;
  code: string | null;
  reissue: { orderId: string; awardId: string } | null;
}

export interface MergeEvalOptions {
  seed?: number;
  users?: number;
  f1?: number;
  quota?: number;
  blacklist?: number;
  none?: number;
  noise?: number;
  // 时间窗里一笔抽奖都没有的投诉人（design §无断点的工单与人工队列）
  noDraw?: number;
}

export interface MergeSummary {
  complainers: number;
  cohorts: Record<Cohort, number>;
  groups: { groupKey: string; kind: string; conclusion: string | null; members: number }[];
  groupingAccuracy: number;
  groupingErrors: string[];
  reissueCoverage: number;
  falseReissues: number;
  noiseMerged: number;
  burstAlerted: boolean;
  burstLatencyMin: number | null;
  rcaRuns: number;
  // 有断点的组数 + 无断点单独排查的人数
  expectedRuns: number;
  noneAnswered: number;
  noDraw: number;
  noDrawAsked: number;
  simulatedMinutes: number;
  passed: boolean;
}

const ontology = loadOntology(loadOntologyYaml());
const MIN = 60_000;

const TEXTS: Record<Cohort, string> = {
  F1: "十分钟前抽中的奖品到现在还没到账，帮忙查一下",
  QUOTA: "抽了几次都只给了兜底积分，这结果不对吧",
  BLACKLIST: "每次都只拿到随机积分，我抽的是不是有问题",
  NONE: "我中的奖到账了吗，帮我核对一下这次抽奖",
};
const NOISE = ["抽满多少次能解锁大奖？", "这个活动中奖率是多少", "活动挺好玩的，支持一下", "代刷代抽加微信", "活动时间到什么时候截止"];

// 从生成器的事实里挑投诉人：每人一笔、各类互不重叠
function pickComplainers(ds: FakeDataset, want: Record<Cohort, number>): Complaint[] {
  const awardOf = new Map(ds.awardRecords.map((r) => [r.orderId, r]));
  const taskOf = new Map(ds.tasks.map((t) => [t.orderId, t]));
  const treeOf = new Map(ds.tree.map((t) => [t.orderId, t]));
  const chainOf = new Map(ds.chain.map((c) => [c.orderId, c]));
  const used = new Set<string>([ds.targetUserId]);
  const out: Complaint[] = [];
  const take = (cohort: Cohort, n: number, ok: (o: FakeDataset["orders"][number]) => boolean, truth: (o: FakeDataset["orders"][number]) => Pick<Complaint, "kind" | "code" | "reissue">) => {
    let got = 0;
    for (const o of ds.orders) {
      if (got >= n) break;
      if (used.has(o.userId) || !ok(o)) continue;
      const rec = awardOf.get(o.orderId);
      if (!rec) continue;
      used.add(o.userId);
      out.push({ userId: o.userId, cohort, content: TEXTS[cohort], drawAt: o.at, drawAwardId: rec.awardId, ...truth(o) });
      got++;
    }
  };
  const before = (o: { at: string }) => o.at < "2026-11-20T09:55:00";
  const blacklisted = new Set(ds.blacklist);
  // 预期结果、没有断点的从故障之前的抽奖里挑（故障之后的发奖也会卡住，会有两个断点）
  take(
    "BLACKLIST",
    want.BLACKLIST,
    (o) => blacklisted.has(o.userId) && before(o) && chainOf.get(o.orderId)?.takeover === true,
    () => ({ kind: "EXPECTED", code: "BLACKLIST_TAKEOVER", reissue: null }),
  );
  take(
    "QUOTA",
    want.QUOTA,
    (o) => !blacklisted.has(o.userId) && before(o) && treeOf.get(o.orderId)?.fallbackReason === "QUOTA_LOCK",
    () => ({ kind: "EXPECTED", code: "QUOTA_LOCK_FALLBACK", reissue: null }),
  );
  take(
    "NONE",
    want.NONE,
    (o) => !blacklisted.has(o.userId) && before(o) && treeOf.get(o.orderId)?.outcome === "AWARD" && taskOf.get(o.orderId)?.state === "COMPLETED",
    () => ({ kind: "NONE", code: null, reissue: null }),
  );
  // F1：故障之后中了奖、发奖任务卡在创建态，且卡住超过 5 分钟（S7 的时限）
  take(
    "F1",
    want.F1,
    (o) =>
      !blacklisted.has(o.userId) &&
      o.at >= "2026-11-20T09:58:00" &&
      o.at <= "2026-11-20T10:30:00" &&
      treeOf.get(o.orderId)?.outcome === "AWARD" &&
      taskOf.get(o.orderId)?.state === "CREATE",
    (o) => ({ kind: "FAULT", code: "AWARD_TASK_STUCK", reissue: { orderId: o.orderId, awardId: taskOf.get(o.orderId)!.awardId } }),
  );
  return out;
}

export async function runMergeEval(o: MergeEvalOptions = {}): Promise<MergeSummary> {
  const want: Record<Cohort, number> = { F1: o.f1 ?? 240, QUOTA: o.quota ?? 25, BLACKLIST: o.blacklist ?? 20, NONE: o.none ?? 20 };
  const ds = generateDataset({ scenario: "F1", seed: o.seed ?? 11, users: o.users ?? 900, blacklistExtra: want.BLACKLIST + 10 });
  const port = new FakeReadPort(ds);
  const complaints = pickComplainers(ds, want);
  const cohorts = { F1: 0, QUOTA: 0, BLACKLIST: 0, NONE: 0 } as Record<Cohort, number>;
  for (const c of complaints) cohorts[c.cohort]++;

  // 模拟时钟：从数据截止时刻开始；F1 的人在前 5 分钟里集中提交，其余均匀混在里面
  let now = Date.parse(ds.dataAsOf);
  const start = now;
  const store = new MemoryIncidentStore();
  const counter = new MemoryTicketCounter();
  const pendingRuns: StartRcaRequest[] = [];
  const runIds = new Map<string, StartRcaRequest>();
  let rcaRuns = 0;
  const engine = new IncidentEngine({
    store,
    ontology,
    port,
    now: () => new Date(now),
    options: { cardWaitMs: 30_000 },
    startRca: async (r) => {
      const runId = r.solo ? `merge_solo_${r.rep.ticketId}` : `merge_${r.groupKey.replace(/[^A-Za-z0-9]/g, "_")}_${r.attempt}`;
      runIds.set(runId, r);
      pendingRuns.push(r);
      return runId;
    },
  });
  let alertAt: number | null = null;
  const burst = new BurstWatcher({ counter, store, onAlert: (a) => void (a.label === "RESULT_WRONG" && alertAt === null && (alertAt = now)) });

  // 代表的 RCA：真实的 RCA 图 + Mock 模型，跑在同一个仿真底座上
  async function runRep(r: StartRcaRequest): Promise<{ status: string; report: RcaReport | null }> {
    rcaRuns++;
    const registry = new ToolRegistry();
    for (const t of createReadPortTools(port)) registry.register(t);
    const graph = compileRcaGraph({
      registry,
      ontology,
      model: new MockModel(),
      evidence: new InMemoryEvidenceStore(),
      results: new InMemoryResultStore(),
      invocations: new InMemoryInvocationLog(),
      breakers: new BreakerRegistry(),
    });
    try {
      const m = r.rep;
      const state = await runRca(graph, {
        runId: `rep_${rcaRuns}`,
        input: {
          ticketText: m.ticketText,
          userId: m.userId,
          activityId: m.activityId,
          reportedAt: m.reportedAt,
          ...(m.drawAt ? { drawAt: m.drawAt } : {}),
          ...(m.drawAwardId ? { drawAwardId: m.drawAwardId } : {}),
          extracted: { userId: m.userId, activityId: m.activityId, claim: m.claim },
        },
      });
      return { status: "DONE", report: state.finalReport ?? null };
    } catch {
      return { status: "FAILED", report: null };
    }
  }

  // 提交节奏：F1 的人 5 分钟内交完；其余 10 分钟内；规则 / 无关的混在里面
  type Sub = { at: number; userId: string; content: string; drawAt: string | null; drawAwardId: string | null; noise: boolean };
  const subs: Sub[] = [];
  const f1 = complaints.filter((c) => c.cohort === "F1");
  const others = complaints.filter((c) => c.cohort !== "F1");
  f1.forEach((c, i) => subs.push({ at: start + Math.floor((i / f1.length) * 5 * MIN), userId: c.userId, content: c.content, drawAt: c.drawAt, drawAwardId: c.drawAwardId, noise: false }));
  others.forEach((c, i) => subs.push({ at: start + Math.floor((i / others.length) * 10 * MIN), userId: c.userId, content: c.content, drawAt: c.drawAt, drawAwardId: c.drawAwardId, noise: false }));
  const noiseN = o.noise ?? 15;
  // 没抽过奖就来问"没到账"的：用户号在仿真底座里没有任何订单
  const noDrawN = o.noDraw ?? 3;
  const noDrawUsers = Array.from({ length: noDrawN }, (_, i) => `nd${String(i + 1).padStart(4, "0")}`);
  noDrawUsers.forEach((u, i) => subs.push({ at: start + Math.floor(((i + 0.5) / noDrawN) * 10 * MIN), userId: u, content: "昨天抽中的奖品一直没到账", drawAt: null, drawAwardId: null, noise: false }));
  for (let i = 0; i < noiseN; i++) subs.push({ at: start + Math.floor((i / noiseN) * 10 * MIN), userId: `x${String(i + 1).padStart(4, "0")}`, content: NOISE[i % NOISE.length]!, drawAt: null, drawAwardId: null, noise: true });
  subs.sort((a, b) => a.at - b.at);

  let noiseMerged = 0;
  let si = 0;
  const model = new MockModel();
  // 每秒一拍：交到点的工单 → 分诊 → 挂 incident；跑完排队的代表 RCA；后台核对 5 人/秒；每分钟看一次突发
  for (let tick = 0; tick < 60 * 60; tick++) {
    now = start + tick * 1000;
    while (si < subs.length && subs[si]!.at <= now) {
      const s = subs[si++]!;
      const ticketText = `用户 ${s.userId} 在活动 ${ds.activity.activityId} 反馈：${s.content}`;
      const tri = await triageTicket(model, { ticketText, content: s.content, category: "AUTO", fromDrawRecord: Boolean(s.drawAt) });
      const label = tri.signals.final;
      await counter.record(ds.activity.activityId, label, s.userId, now);
      if (label !== "RESULT_WRONG" && label !== "SYSTEM_ERROR") continue;
      if (s.noise) noiseMerged++;
      await engine.attach({
        ticketId: `t_${s.userId}`,
        userId: s.userId,
        activityId: ds.activity.activityId,
        label,
        ticketText,
        claim: tri.extract?.claim ?? s.content,
        reportedAt: new Date(now).toISOString(),
        drawAt: s.drawAt,
        drawAwardId: s.drawAwardId,
      });
    }
    while (pendingRuns.length) {
      const r = pendingRuns.shift()!;
      const runId = [...runIds.entries()].find(([, x]) => x === r)![0];
      await engine.onRunFinished(runId, await runRep(r));
    }
    await engine.verifierTick(5);
    if (now % MIN === 0) await burst.tick(now);
    const open = [...store.members.values()].some((m) => ["PENDING", "GROUPED", "SOLO", "VERIFY"].includes(m.status));
    if (si >= subs.length && !open && pendingRuns.length === 0 && tick % 60 === 0) break;
  }
  await engine.flushCards(true);

  // ---------- 打分 ----------
  const errors: string[] = [];
  const groupOfUser = new Map([...store.members.values()].map((m) => [m.userId, m]));
  const keyByCohort = new Map<Cohort, Set<string>>();
  let correct = 0;
  for (const c of complaints) {
    const m = groupOfUser.get(c.userId);
    if (!m || !m.groupKey) {
      errors.push(`${c.userId}（${c.cohort}）没有分组`);
      continue;
    }
    const code = m.groupKey === "NONE" ? null : m.groupKey.split("|")[2]!;
    if (m.kind === c.kind && code === c.code) correct++;
    else errors.push(`${c.userId}（${c.cohort}）分到了 ${m.groupKey}`);
    (keyByCohort.get(c.cohort) ?? keyByCohort.set(c.cohort, new Set()).get(c.cohort)!).add(m.groupKey);
  }
  for (const [cohort, keys] of keyByCohort) if (keys.size > 1) errors.push(`${cohort} 被拆成了 ${keys.size} 组：${[...keys].join("、")}`);
  const allKeys = [...keyByCohort.values()].map((s) => [...s][0]);
  if (new Set(allKeys).size !== allKeys.length) errors.push("不同类的人被并进了同一组");

  let covered = 0;
  let falseReissue = 0;
  for (const c of complaints) {
    const m = groupOfUser.get(c.userId);
    const carded = m && (m.status === "CARDED" || m.status === "VERIFIED");
    if (c.reissue) {
      if (carded && m.orderId === c.reissue.orderId && m.awardId === c.reissue.awardId) covered++;
      else errors.push(`${c.userId} 没有生成补发（状态 ${m?.status ?? "无"}${m?.orderId ? `，订单 ${m.orderId}` : ""}）`);
    } else if (carded) falseReissue++;
  }
  const groups = [...store.groups.values()].map((g) => ({
    groupKey: g.groupKey,
    kind: g.kind,
    conclusion: g.conclusion,
    members: [...store.members.values()].filter((m) => m.groupKey === g.groupKey).length,
  }));
  const f1Count = cohorts.F1;
  const noneMembers = complaints.filter((c) => c.cohort === "NONE").map((c) => groupOfUser.get(c.userId));
  const noneAnswered = noneMembers.filter((m) => m?.status === "ANSWERED").length;
  for (const c of complaints.filter((x) => x.cohort === "NONE")) {
    const m = groupOfUser.get(c.userId);
    if (m?.status !== "ANSWERED") errors.push(`${c.userId}（NONE）单独排查后是 ${m?.status ?? "无"}：${m?.result ?? ""}`);
  }
  const noDrawAsked = noDrawUsers.filter((u) => groupOfUser.get(u)?.status === "NEED_DRAW").length;
  for (const u of noDrawUsers) if (groupOfUser.get(u)?.status !== "NEED_DRAW") errors.push(`${u}（没抽过奖）是 ${groupOfUser.get(u)?.status ?? "无"}，应该请他在那次抽奖上反馈`);
  const expectedRuns = groups.filter((g) => g.kind !== "NONE").length + cohorts.NONE;
  const groupingAccuracy = complaints.length ? correct / complaints.length : 0;
  const reissueCoverage = f1Count ? covered / f1Count : 0;
  const burstLatencyMin = alertAt === null ? null : (alertAt - start) / MIN;
  const groupingErrorsOnly = errors.filter((e) => !e.includes("没有生成补发") && !e.includes("单独排查后") && !e.includes("没抽过奖"));
  const passed =
    complaints.length > 200 &&
    groupingErrorsOnly.length === 0 &&
    groupingAccuracy === 1 &&
    reissueCoverage === 1 &&
    falseReissue === 0 &&
    noiseMerged === 0 &&
    burstLatencyMin !== null &&
    burstLatencyMin <= 5 &&
    noneAnswered === cohorts.NONE &&
    noDrawAsked === noDrawN &&
    rcaRuns === expectedRuns;
  return {
    complainers: complaints.length,
    cohorts,
    groups,
    groupingAccuracy,
    groupingErrors: errors.slice(0, 20),
    reissueCoverage,
    falseReissues: falseReissue,
    noiseMerged,
    burstAlerted: alertAt !== null,
    burstLatencyMin,
    rcaRuns,
    expectedRuns,
    noneAnswered,
    noDraw: noDrawN,
    noDrawAsked,
    simulatedMinutes: Math.round((now - start) / MIN),
    passed,
  };
}
