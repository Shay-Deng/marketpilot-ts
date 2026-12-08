import { createHash } from "node:crypto";
import type { GroupConclusion, GroupKind, MarketingReadPort, RcaReport, SubmitRunRequest, TriageLabel } from "@marketpilot/contracts";
import { type BreakResult, type ChainSnapshot, type DrawDistributionResult, findFirstBreak, type Ontology, testDrawDistribution } from "@marketpilot/operators";
import { isProbabilityComplaint } from "./classify.js";
import { groupOf, reissueTarget } from "./group.js";
import { readChainSnapshot } from "./snapshot.js";
import type { GroupRow, IncidentRow, IncidentStore, MemberRow } from "./store.js";

// 归并与按人补发（design.md §工作流③ 归并、§Agent② 批量模式与子 Agent）
//   1. 同类工单按 (活动, 标签, 时间窗) 挂到同一个 incident；一个人也开，人多了自动变批量
//   2. 按底座记录分组：分组键 = 阶段 + 不变量 + 错误码（代码算，不调模型）
//   3. 每组一个代表跑完整 RCA，同一个分组键只起一次排查
//   4. 组员由代码逐人核对（再读一次底座，分组键一致、补发目标绑得上），按人生成补发，每张卡最多 50 人
//   5. 前 200 人当场分组下结论；其余进后台核对队列，限速核对，补发同样覆盖
//   6. 没有断点的不共用结论（design §无断点的工单与人工队列）：对得上抽奖的逐人单独排查（每 incident 每小时上限），
//      对不上任何抽奖的请用户在那次抽奖上反馈，超上限的转人工
//   7. 概率类质疑（design §工作流③ 概率类投诉）：没有断点就按模板答复，不逐人排查；结果不对突发时做一次出奖分布检验，
//      偏离了才恢复逐人排查

export interface TicketIn {
  ticketId: string;
  userId: string;
  activityId: string;
  label: TriageLabel;
  ticketText: string;
  claim: string;
  reportedAt: string;
  drawAt: string | null;
  drawAwardId: string | null;
}

export interface StartRcaRequest {
  incidentKey: string;
  groupKey: string;
  rep: MemberRow;
  attempt: number;
  // 突发的 incident 排查优先级升到最高
  priority: "high" | "normal";
  // 无断点组员的单独排查：幂等键按工单和发起时间算，不按组
  solo?: { soloAt: string };
}

// 排查 run 的输入：组代表、单独排查、人工发起的单独排查共用
export function rcaInputOf(m: MemberRow, groupKey: string): SubmitRunRequest["input"] {
  return {
    ticketText: m.ticketText,
    userId: m.userId,
    activityId: m.activityId,
    reportedAt: m.reportedAt,
    ...(m.drawAt ? { drawAt: m.drawAt } : {}),
    ...(m.drawAwardId ? { drawAwardId: m.drawAwardId } : {}),
    incidentKey: m.incidentKey,
    groupKey,
    ticketId: m.ticketId,
    // 分诊时已经抽取过：RCA 直接复用，不再调一次模型
    extracted: { userId: m.userId, activityId: m.activityId, claim: m.claim },
  };
}

// 概率类质疑、链路没有断点时的预期结果码（答复模板见 reply.ts）
export const PROBABILITY_NORMAL = "PROBABILITY_NORMAL";

export function soloKeyOf(ticketId: string, soloAt: string): string {
  return `solo-${ticketId}-${Date.parse(soloAt)}`;
}

// 单独排查的结论 → 组员状态（代码归类）
//   不是故障 → 按预期结果或正常结果答复；找到根因 → 分歧，转人工；拿不准、没跑完 → 转人工
export function soloOutcomeOf(outcome: { status: string; report: RcaReport | null }): { status: "ANSWERED" | "MANUAL"; expectedCode: string | null; result: string } {
  const r = outcome.status === "DONE" ? outcome.report : null;
  if (r?.verdict === "NO_ISSUE") return { status: "ANSWERED", expectedCode: r.expectedCode ?? null, result: r.expectedCode ? `单独排查：不是故障（${r.expectedCode}）` : "单独排查：链路正常" };
  if (r?.verdict === "ROOT_CAUSE_FOUND") return { status: "MANUAL", expectedCode: null, result: "分歧用例：代码没看出断点，单独排查却找到根因，转人工确认" };
  return { status: "MANUAL", expectedCode: null, result: "单独排查没能查实，转人工" };
}

export interface EngineOptions {
  sampleSize: number;
  cardSize: number;
  quietMs: number;
  maxAttempts: number;
  // 不满 50 人的补发卡最多等多久就先出
  cardWaitMs: number;
  // 无断点组员单独排查的上限：每个 incident 每小时最多几次
  soloPerHour: number;
}

export const DEFAULT_ENGINE_OPTIONS: EngineOptions = { sampleSize: 200, cardSize: 50, quietMs: 30 * 60_000, maxAttempts: 2, cardWaitMs: 30_000, soloPerHour: 20 };

export interface EngineDeps {
  store: IncidentStore;
  ontology: Ontology;
  port: MarketingReadPort;
  startRca: (req: StartRcaRequest) => Promise<string>;
  // 读底座 + 定位断点；默认用 port 取快照、ontology 算断点（单测可以替换）
  inspect?: (m: MemberRow) => Promise<{ br: BreakResult; snap: ChainSnapshot }>;
  now?: () => Date;
  options?: Partial<EngineOptions>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

const MINUTE = 60_000;

// incidentKey = hash(活动, 标签, 开启时的窗口)
export function incidentKeyOf(activityId: string, label: TriageLabel, openedMs: number): string {
  const minute = Math.floor(openedMs / MINUTE) * MINUTE;
  return `inc_${createHash("sha256").update(`${activityId}|${label}|${minute}`).digest("hex").slice(0, 24)}`;
}

export function cardIdOf(incidentKey: string, groupKey: string, firstTicketId: string): string {
  return `card_${createHash("sha256").update(`${incidentKey}|${groupKey}|${firstTicketId}`).digest("hex").slice(0, 20)}`;
}

// 代表的 RCA 结论 → 组结论（代码归类，模型不参与）
//   有根因且能补发 → REISSUE；有根因但没有补发动作 → FIX_FIRST
//   不是故障：分组键是故障断点的算分歧用例，转人工；预期结果 / 没有断点的给"不是故障"的答复
//   查不实 → 转人工
export function conclusionOf(kind: GroupKind, report: RcaReport): { conclusion: GroupConclusion; divergent: boolean } {
  if (report.verdict === "ROOT_CAUSE_FOUND") {
    const reissue = report.actions.some((a) => a.type === "REISSUE_AWARD");
    return { conclusion: reissue && kind === "FAULT" ? "REISSUE" : "FIX_FIRST", divergent: false };
  }
  if (report.verdict === "NO_ISSUE") return kind === "FAULT" ? { conclusion: "MANUAL", divergent: true } : { conclusion: "NOT_FAULT", divergent: false };
  return { conclusion: "MANUAL", divergent: false };
}

export class IncidentEngine {
  private readonly d: EngineDeps;
  readonly o: EngineOptions;
  constructor(d: EngineDeps) {
    this.d = d;
    this.o = { ...DEFAULT_ENGINE_OPTIONS, ...d.options };
  }

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }
  private iso(): string {
    return this.now().toISOString();
  }
  private log(msg: string, extra?: Record<string, unknown>): void {
    this.d.log?.(msg, extra);
  }

  // ① 挂到 incident（结果不对、系统报错两类）；前 200 人当场分组
  async attach(t: TicketIn): Promise<MemberRow> {
    const s = this.d.store;
    const now = this.now();
    const at = now.toISOString();
    const quietSince = new Date(now.getTime() - this.o.quietMs).toISOString();
    let inc = await s.openIncidentFor(t.activityId, t.label, quietSince);
    if (!inc) {
      // 先关掉已经安静的：同一 (活动, 标签) 同一时刻只有一个进行中的
      await s.closeQuietIncidents(quietSince, at);
      const row: IncidentRow = {
        incidentKey: incidentKeyOf(t.activityId, t.label, now.getTime()),
        activityId: t.activityId,
        label: t.label,
        status: "OPEN",
        openedAt: at,
        lastTicketAt: at,
        closedAt: null,
        burst: false,
        burstAt: null,
        burstReason: null,
        probCheck: null,
        probCheckAt: null,
        probCheckDetail: null,
      };
      inc = await s.insertIncident(row);
      this.log("开 incident", { incidentKey: inc.incidentKey, activityId: t.activityId, label: t.label });
    }
    await s.touchIncident(inc.incidentKey, at);
    const systemError = t.label === "SYSTEM_ERROR";
    const m = await s.addMember({
      incidentKey: inc.incidentKey,
      ticketId: t.ticketId,
      userId: t.userId,
      activityId: t.activityId,
      // 系统报错只为计数和告警归并，直接转值班，不起 RCA
      status: systemError ? "MANUAL" : "PENDING",
      groupKey: null,
      kind: null,
      orderId: null,
      awardId: null,
      ticketText: t.ticketText,
      claim: t.claim,
      reportedAt: t.reportedAt,
      drawAt: t.drawAt,
      drawAwardId: t.drawAwardId,
      mismatches: 0,
      cardId: null,
      result: systemError ? "系统报错：已转技术值班" : null,
      runId: null,
      soloAt: null,
      expectedCode: null,
      updatedAt: at,
    });
    if (m.status === "PENDING" && m.rank <= this.o.sampleSize) await this.process(m);
    return (await s.getMember(t.ticketId)) ?? m;
  }

  // 读一次底座，把这个人放进对应的组：PENDING 是第一次分组，VERIFY 是组有结论后的核对
  async process(m: MemberRow): Promise<void> {
    if (this.d.inspect) {
      const r = await this.d.inspect(m);
      await this.place(m, r.br, r.snap);
      return;
    }
    const snap = await readChainSnapshot(this.d.port, {
      userId: m.userId,
      activityId: m.activityId,
      reportedAt: m.reportedAt,
      drawAt: m.drawAt,
      drawAwardId: m.drawAwardId,
    });
    const br = findFirstBreak(snap, this.d.ontology);
    await this.place(m, br, snap);
  }

  private async place(m: MemberRow, br: BreakResult, snap: ChainSnapshot): Promise<void> {
    const s = this.d.store;
    const g = groupOf(br);
    const target = reissueTarget(br, snap);
    // 核对时分组键变了：移出原组，按新的键归组
    const mismatched = m.groupKey !== null && m.groupKey !== g.key;
    if (mismatched) this.log("核对不一致，重新分组", { ticketId: m.ticketId, from: m.groupKey, to: g.key });
    const group = await s.ensureGroup({
      incidentKey: m.incidentKey,
      groupKey: g.key,
      kind: g.kind,
      stage: g.stage,
      invariantId: g.invariantId,
      code: g.code,
      repTicketId: null,
      runId: null,
      attempts: 0,
      verdict: null,
      expectedCode: null,
      conclusion: null,
      divergent: false,
      createdAt: this.iso(),
    });
    const base = {
      groupKey: g.key,
      kind: g.kind,
      orderId: target?.orderId ?? g.orderId,
      awardId: target?.awardId ?? null,
      mismatches: m.mismatches + (mismatched ? 1 : 0),
      updatedAt: this.iso(),
    };
    if (g.kind === "NONE") {
      await this.placeNone({ ...m, ...base }, snap);
      return;
    }
    if (group.conclusion) {
      // 组已经有结论：这次读底座就是核对
      await this.apply({ ...m, ...base }, group, target);
      return;
    }
    await s.updateMember(m.ticketId, { ...base, status: "GROUPED" });
    await this.ensureRep(group, { ...m, ...base, status: "GROUPED" });
  }

  // 没有断点：不选代表、不挂组结论，逐人处理
  private async placeNone(m: MemberRow, snap: ChainSnapshot): Promise<void> {
    const s = this.d.store;
    // 订单读失败（null）不下结论：抛给调用方，下一轮再试
    if (snap.orders === null) throw new Error("读抽奖订单失败，稍后重试");
    const common = { groupKey: m.groupKey, kind: m.kind, orderId: m.orderId, awardId: m.awardId, mismatches: m.mismatches };
    if (!m.drawAt && snap.orders.length === 0) {
      await s.updateMember(m.ticketId, { ...common, status: "NEED_DRAW", result: "时间窗里没有抽奖记录，请用户在那次抽奖上反馈", updatedAt: this.iso() });
      return;
    }
    const inc = await s.getIncident(m.incidentKey);
    // 概率类质疑：单人的几次抽奖证明不了概率对不对，链路又没有断点，按模板答复，不起排查、不调模型。
    //   这个 incident 的出奖分布检验判了偏离之后，恢复逐人排查
    if (isProbabilityComplaint(m.ticketText) && inc?.probCheck !== "DEVIATED") {
      await s.updateMember(m.ticketId, { ...common, status: "ANSWERED", expectedCode: PROBABILITY_NORMAL, result: "概率类质疑：链路核对没有断点，按模板答复，不起排查", updatedAt: this.iso() });
      return;
    }
    const now = this.now();
    const used = await s.countSolo(m.incidentKey, new Date(now.getTime() - 60 * MINUTE).toISOString());
    if (used >= this.o.soloPerHour) {
      await s.updateMember(m.ticketId, { ...common, status: "MANUAL", result: `本 incident 一小时内已单独排查 ${used} 次，超出上限，转人工`, updatedAt: this.iso() });
      return;
    }
    await this.startSolo({ ...m, ...common }, inc?.burst ? "high" : "normal");
  }

  // 起一次单独排查：先占额度再起 run，并发时宁可少起，不多起；没起成就退回 PENDING，下一轮再试
  private async startSolo(m: MemberRow, priority: "high" | "normal"): Promise<void> {
    const s = this.d.store;
    const soloAt = this.iso();
    await s.updateMember(m.ticketId, { groupKey: m.groupKey, kind: m.kind, orderId: m.orderId, awardId: m.awardId, mismatches: m.mismatches, status: "SOLO", soloAt, runId: null, result: null, expectedCode: null, updatedAt: soloAt });
    try {
      const runId = await this.d.startRca({ incidentKey: m.incidentKey, groupKey: m.groupKey ?? "NONE", rep: m, attempt: 1, priority, solo: { soloAt } });
      await s.updateMember(m.ticketId, { runId });
      this.log("无断点，单独排查", { ticketId: m.ticketId, runId });
    } catch (err) {
      await s.updateMember(m.ticketId, { status: "PENDING", soloAt: null, updatedAt: this.iso() });
      throw err;
    }
  }

  // 结果不对的突发（design §工作流③ 概率类投诉）：读该活动最近 60 分钟的出奖分布，和配置概率做卡方检验，全程不调模型
  //   偏离：之前按模板答复的概率类质疑转人工复核，最近一个起高优先级排查；之后进来的概率类质疑恢复逐人排查
  //   样本不足：不下结论，下次突发再查；查过正常或偏离的不重复查
  async onBurst(incidentKey: string): Promise<DrawDistributionResult | null> {
    const s = this.d.store;
    const inc = await s.getIncident(incidentKey);
    if (!inc || inc.label !== "RESULT_WRONG" || (inc.probCheck !== null && inc.probCheck !== "INSUFFICIENT")) return null;
    const now = this.now();
    const window = { from: new Date(now.getTime() - 60 * MINUTE).toISOString(), to: now.toISOString() };
    const dist = await this.d.port.getDrawDistribution({ activityId: inc.activityId, window });
    const r = testDrawDistribution(dist.cells);
    const detail = dist.excluded > 0 ? `${r.reason}；另有 ${dist.excluded} 次被责任链接管，不参与统计` : r.reason;
    await s.markProbCheck(incidentKey, now.toISOString(), r.verdict, detail);
    this.log("出奖分布检验", { incidentKey, verdict: r.verdict, detail });
    if (r.verdict !== "DEVIATED") return r;
    const answered = (await s.membersOf(incidentKey, { statuses: ["ANSWERED"] })).filter((m) => m.expectedCode === PROBABILITY_NORMAL).sort((a, b) => b.rank - a.rank);
    const [latest, ...earlier] = answered;
    for (const m of earlier) {
      await s.updateMember(m.ticketId, { status: "MANUAL", result: "出奖分布检验偏离配置：之前的模板答复需要人工复核", updatedAt: this.iso() });
    }
    if (latest) await this.startSolo(latest, "high");
    return r;
  }

  // 按组结论处理一个已核对的人
  private async apply(m: MemberRow, group: GroupRow, target: { orderId: string; awardId: string } | null): Promise<void> {
    const s = this.d.store;
    const at = this.iso();
    const common = { groupKey: m.groupKey, kind: m.kind, mismatches: m.mismatches, updatedAt: at };
    switch (group.conclusion) {
      case "REISSUE":
        if (target) await s.updateMember(m.ticketId, { ...common, status: "VERIFIED", orderId: target.orderId, awardId: target.awardId, result: "核对通过，等补发审批" });
        else await s.updateMember(m.ticketId, { ...common, status: "MANUAL", result: "核对时没有可补发的订单（可能已经到账），转人工确认" });
        break;
      case "FIX_FIRST":
        await s.updateMember(m.ticketId, { ...common, status: "ANSWERED", result: "平台问题，等修复上线后统一处理" });
        break;
      case "NOT_FAULT":
        await s.updateMember(m.ticketId, { ...common, status: "ANSWERED", result: group.expectedCode ? `不是故障：${group.expectedCode}` : "不是故障：链路正常" });
        break;
      default:
        await s.updateMember(m.ticketId, { ...common, status: "MANUAL", result: group.divergent ? "分歧用例：有断点，排查却判成不是故障，转人工确认" : "没能查实，转人工" });
    }
  }

  // 这一组还没有代表就抢一个，起 RCA
  private async ensureRep(group: GroupRow, m: MemberRow): Promise<void> {
    if (group.repTicketId || group.conclusion) return;
    const s = this.d.store;
    if (!(await s.claimGroup(m.incidentKey, group.groupKey, m.ticketId))) return;
    const inc = await s.getIncident(m.incidentKey);
    const attempt = group.attempts + 1;
    try {
      const runId = await this.d.startRca({ incidentKey: m.incidentKey, groupKey: group.groupKey, rep: m, attempt, priority: inc?.burst ? "high" : "normal" });
      await s.updateGroup(m.incidentKey, group.groupKey, { runId, attempts: attempt });
      this.log("组代表开始排查", { incidentKey: m.incidentKey, groupKey: group.groupKey, rep: m.userId, runId, attempt });
    } catch (err) {
      // 没建成：放掉代表，下一个挂进来的人可以重新抢
      await s.updateGroup(m.incidentKey, group.groupKey, { repTicketId: null, runId: null });
      throw err;
    }
  }

  // 代表的 RCA 结束：结论挂到组上，组里等结论的人进核对
  async onRunFinished(runId: string, outcome: { status: string; report: RcaReport | null }): Promise<void> {
    const s = this.d.store;
    const group = await s.groupByRun(runId);
    if (!group) {
      const solo = await s.memberByRun(runId);
      if (solo?.status !== "SOLO") return;
      const o = soloOutcomeOf(outcome);
      await s.updateMember(solo.ticketId, { status: o.status, expectedCode: o.expectedCode, result: o.result, updatedAt: this.iso() });
      this.log("单独排查结束", { ticketId: solo.ticketId, runId, status: o.status });
      return;
    }
    if (group.conclusion) return;
    if (outcome.status !== "DONE" || !outcome.report) {
      if (group.attempts < this.o.maxAttempts) {
        // 换一个人（或同一个人）重来
        await s.updateGroup(group.incidentKey, group.groupKey, { repTicketId: null, runId: null });
        const waiting = await s.membersOf(group.incidentKey, { groupKey: group.groupKey, statuses: ["GROUPED"] });
        const next = waiting.find((x) => x.ticketId !== group.repTicketId) ?? waiting[0];
        this.log("组代表排查没跑完，换人重来", { incidentKey: group.incidentKey, groupKey: group.groupKey, runId, status: outcome.status });
        if (next) await this.ensureRep({ ...group, repTicketId: null, runId: null }, next);
        return;
      }
      await s.updateGroup(group.incidentKey, group.groupKey, { conclusion: "MANUAL", verdict: null });
    } else {
      const c = conclusionOf(group.kind, outcome.report);
      await s.updateGroup(group.incidentKey, group.groupKey, {
        verdict: outcome.report.verdict,
        expectedCode: outcome.report.expectedCode ?? null,
        conclusion: c.conclusion,
        divergent: c.divergent,
      });
      this.log("组结论", { incidentKey: group.incidentKey, groupKey: group.groupKey, verdict: outcome.report.verdict, conclusion: c.conclusion });
    }
    for (const m of await s.membersOf(group.incidentKey, { groupKey: group.groupKey, statuses: ["GROUPED"] })) {
      await s.updateMember(m.ticketId, { status: "VERIFY", updatedAt: this.iso() });
    }
  }

  // 后台核对：前 200 人不限速；200 人之外每次最多 paced 个（调用方按 1 秒一次调，约 5 人/秒）
  async verifierTick(paced: number): Promise<{ processed: number; failed: number }> {
    const s = this.d.store;
    const sample = await s.dueMembers({ statuses: ["PENDING", "VERIFY"], minRank: 1, maxRank: this.o.sampleSize, limit: 50 });
    const rest = paced > 0 ? await s.dueMembers({ statuses: ["PENDING", "VERIFY"], minRank: this.o.sampleSize + 1, maxRank: Number.MAX_SAFE_INTEGER, limit: paced }) : [];
    let processed = 0;
    let failed = 0;
    for (const m of [...sample, ...rest]) {
      try {
        await this.process(m);
        processed++;
      } catch (err) {
        failed++;
        this.log("核对失败，下一轮再试", { ticketId: m.ticketId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    await this.flushCards(false);
    return { processed, failed };
  }

  // 补发卡：够 50 人就出一张；不满 50 人的，等最早核对通过的那个人等够时限（默认 30 秒）再出。
  //   不按"组里暂时没人在等核对"就出：工单是陆续进来的，每个空档都出一张会把 60 人拆成二十几张小卡
  async flushCards(force: boolean): Promise<number> {
    const s = this.d.store;
    let made = 0;
    for (const g of await s.groupsWithVerified()) {
      const verified = (await s.membersOf(g.incidentKey, { groupKey: g.groupKey, statuses: ["VERIFIED"], uncarded: true })).sort((a, b) => a.rank - b.rank);
      let rest = verified;
      while (rest.length >= this.o.cardSize) {
        await this.makeCard(g, rest.slice(0, this.o.cardSize));
        rest = rest.slice(this.o.cardSize);
        made++;
      }
      if (rest.length === 0) continue;
      const oldest = Math.min(...rest.map((m) => Date.parse(m.updatedAt)));
      if (force || this.now().getTime() - oldest >= this.o.cardWaitMs) {
        await this.makeCard(g, rest);
        made++;
      }
    }
    return made;
  }

  private async makeCard(g: GroupRow, members: MemberRow[]): Promise<void> {
    const cardId = cardIdOf(g.incidentKey, g.groupKey, members[0]!.ticketId);
    await this.d.store.createCard(
      { cardId, incidentKey: g.incidentKey, groupKey: g.groupKey, runId: g.runId, status: "OPEN", createdAt: this.iso(), decidedBy: null, decidedAt: null },
      members.map((m) => m.ticketId),
    );
    this.log("生成补发审批卡", { cardId, incidentKey: g.incidentKey, groupKey: g.groupKey, users: members.length });
  }

  async closeQuiet(): Promise<string[]> {
    const now = this.now();
    return this.d.store.closeQuietIncidents(new Date(now.getTime() - this.o.quietMs).toISOString(), now.toISOString());
  }
}
