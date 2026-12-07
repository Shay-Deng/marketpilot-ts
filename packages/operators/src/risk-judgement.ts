// 风控研判的代码部分（design.md §活动风险 事中 4–5、RiskBrief 输出校验、紧急程度、研判 Agent 内部流程 1–2、6；plan-phase2.md M16）
// 批次、群体证据的每一项、证据指向、处置名单、置信度、紧急程度、输出校验全由代码算（硬约束 4）；模型只把证据串成判断
import { binomialUpperTail, isRiskAccount } from "./activity-signals.js";

export type RiskVerdictName = "GANG_REENTRY" | "ACQUISITION_NORMAL" | "ACQUISITION_FRAUD" | "CONFIG_LOOPHOLE" | "INCONCLUSIVE";
export type RiskEvidenceTypeName = "REGISTRATION" | "DEVICE" | "GANG_LINK" | "TIMING" | "TEXT" | "ACQUISITION" | "WIN_RATE" | "NETWORK" | "PROFILE" | "CONFIG";
export type RiskDirectionName = "SUSPICIOUS" | "BENIGN" | "NEUTRAL";
export type RiskActionName = "ADD_TO_RISK_LIST" | "ADJUST_POLICY" | "LINK_RCA" | "HOLD_FOR_REVIEW";

// 批次里的一个账号：抽奖聚合、注册归因、中台画像（营销 / 全部场景、ACTIVE 的那条），没有就是 null
export interface BatchAccount {
  userId: string;
  draws: { draws: number; highValueWins: number; firstDrawAtMs: number; lastDrawAtMs: number; gapsMs: number[] } | null;
  registration: {
    registeredAtMs: number;
    planId: string | null;
    channelCode: string | null;
    deviceId: string;
    deviceModel: string | null;
    ipSegment: string | null;
    phoneKind: string;
    addressKey: string | null;
    addressVariant: number;
    activeDays7d: number;
  } | null;
  profile: { level: string; labels: string[]; gangId: string | null; strategyVersion: string | null; updatedAtMs: number; status: string; score: number } | null;
}

// 一条由代码算出的证据：类型、指向、给人和模型看的摘要、原始指标
export interface RiskEvidenceFact {
  type: RiskEvidenceTypeName;
  direction: RiskDirectionName;
  summary: string;
  metrics: Record<string, number | string | boolean | null>;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LEVEL_RANK: Record<string, number> = { LOW: 0, MEDIUM: 1, MEDIUM_HIGH: 2, HIGH: 3 };
// 能批量过验证的设备类标签：命中后只给兜底奖才有用（design §从画像到动作）
const GROUP_DEVICE_LABELS = new Set(["DEVICE.GROUP_CONTROL", "DEVICE.CLOUD_PHONE", "DEVICE.DEVICE_FARM", "DEVICE.EMULATOR", "DEVICE.MULTI_OPEN"]);
export const RISK_BATCH_MAX = 500;

const pct = (x: number) => `${Math.round(x * 100)}%`;
const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

// 变异系数：越接近 0 越"机械"
function cv(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (mean === 0) return 0;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
  return sd / mean;
}

function activeProfile(a: BatchAccount) {
  return a.profile && a.profile.status === "ACTIVE" ? a.profile : null;
}

const networkOnly = (labels: readonly string[]) => labels.length > 0 && labels.every((l) => l.startsWith("NETWORK."));
const hasGroupLabel = (labels: readonly string[]) => labels.some((l) => l.startsWith("GANG.") || GROUP_DEVICE_LABELS.has(l));

function deviceCounts(accounts: BatchAccount[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const a of accounts) if (a.registration) m.set(a.registration.deviceId, (m.get(a.registration.deviceId) ?? 0) + 1);
  return m;
}

// ---------- 1. 批次（唤醒包里的"批次引用"） ----------

// 时间窗里抽过奖、又不在本活动风险名单里的账号中，取：中台风险账号、窗口内（含前 30 分钟）新标的、24 小时内新注册的；
// 再把和它们共用设备的账号拉进来（中台漏标的同伙）。上限 500 个，按抽奖次数多的优先
export function selectRiskBatch(input: { accounts: BatchAccount[]; window: { fromMs: number; toMs: number }; listed: ReadonlySet<string>; nowMs: number }): {
  members: string[];
  reasons: Record<string, string>;
} {
  const reasons: Record<string, string> = {};
  const pool = input.accounts.filter((a) => a.draws && a.draws.draws > 0 && !input.listed.has(a.userId));
  for (const a of pool) {
    const p = activeProfile(a);
    if (p && isRiskAccount(p.level, p.labels)) reasons[a.userId] = `风险账号（中台 ${p.level} · ${p.labels.slice(0, 2).join("、")}）`;
    else if (p && (LEVEL_RANK[p.level] ?? 0) >= 1 && p.updatedAtMs >= input.window.fromMs - 30 * MIN)
      reasons[a.userId] = `窗口内新标（中台 ${p.level} · ${p.labels.slice(0, 2).join("、")}）`;
    else if (a.registration && a.registration.registeredAtMs >= input.nowMs - DAY) reasons[a.userId] = "24 小时内新注册";
  }
  const devices = new Set(pool.filter((a) => reasons[a.userId] && a.registration).map((a) => a.registration!.deviceId));
  for (const a of pool) {
    if (!reasons[a.userId] && a.registration && devices.has(a.registration.deviceId)) reasons[a.userId] = `和批次账号共用设备 ${a.registration.deviceId}`;
  }
  const members = pool
    .filter((a) => reasons[a.userId])
    .sort((x, y) => (y.draws?.draws ?? 0) - (x.draws?.draws ?? 0) || x.userId.localeCompare(y.userId))
    .slice(0, RISK_BATCH_MAX)
    .map((a) => a.userId);
  const kept = new Set(members);
  return { members, reasons: Object.fromEntries(Object.entries(reasons).filter(([u]) => kept.has(u))) };
}

// ---------- 2. 基础证据（固定执行） ----------

function registrationFact(accounts: BatchAccount[], nowMs: number): RiskEvidenceFact {
  const regs = accounts.filter((a) => a.registration).map((a) => a.registration!);
  if (regs.length === 0) return { type: "REGISTRATION", direction: "NEUTRAL", summary: "批次账号都没有注册归因数据", metrics: { accounts: 0 } };
  const fresh = regs.filter((r) => r.registeredAtMs >= nowMs - DAY).map((r) => r.registeredAtMs).sort((a, b) => a - b);
  const freshShare = fresh.length / regs.length;
  const gaps = fresh.slice(1).map((t, i) => t - fresh[i]!);
  const spanMin = fresh.length ? (fresh[fresh.length - 1]! - fresh[0]!) / MIN : 0;
  const gapCv = cv(gaps);
  const ageDays = median(regs.map((r) => (nowMs - r.registeredAtMs) / DAY));
  const metrics = { accounts: regs.length, fresh24h: fresh.length, freshShare: round(freshShare), spanMinutes: round(spanMin, 1), gapCv: round(gapCv), medianAgeDays: round(ageDays, 1) };
  if (freshShare >= 0.6) {
    const head = `${regs.length} 个账号里 ${fresh.length} 个是 24 小时内注册的，集中在 ${Math.round(spanMin)} 分钟内，注册间隔的变异系数 ${gapCv.toFixed(2)}`;
    if ((gapCv < 0.25 && fresh.length >= 5) || (spanMin <= 15 && fresh.length >= 8)) return { type: "REGISTRATION", direction: "SUSPICIOUS", summary: `${head}（节奏机械 / 过于集中）`, metrics };
    if (gapCv >= 0.35 && spanMin > 60) return { type: "REGISTRATION", direction: "BENIGN", summary: `${head}（陆续注册，节奏自然）`, metrics };
    return { type: "REGISTRATION", direction: "NEUTRAL", summary: head, metrics };
  }
  if (freshShare <= 0.2 && ageDays >= 3) {
    return { type: "REGISTRATION", direction: "BENIGN", summary: `${regs.length} 个账号大多是老账号（注册时长中位数 ${ageDays.toFixed(0)} 天），注册时间分散`, metrics };
  }
  return { type: "REGISTRATION", direction: "NEUTRAL", summary: `${regs.length} 个账号里 ${fresh.length} 个是 24 小时内注册的`, metrics };
}

function deviceFact(accounts: BatchAccount[]): RiskEvidenceFact {
  const regs = accounts.filter((a) => a.registration);
  const counts = deviceCounts(accounts);
  const shared = regs.filter((a) => counts.get(a.registration!.deviceId)! >= 2).length;
  const maxPer = Math.max(0, ...counts.values());
  const labeled = accounts.filter((a) => activeProfile(a)?.labels.some((l) => GROUP_DEVICE_LABELS.has(l))).length;
  const n = Math.max(1, accounts.length);
  const sharedShare = regs.length ? shared / regs.length : 0;
  const labelShare = labeled / n;
  const models = new Map<string, number>();
  for (const a of regs) if (a.registration!.deviceModel) models.set(a.registration!.deviceModel, (models.get(a.registration!.deviceModel) ?? 0) + 1);
  const [topModel, topModelCount] = [...models.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["-", 0];
  const summary =
    `${regs.length} 个账号用了 ${counts.size} 台设备，${shared} 个和别的批次账号共用设备（一台最多 ${maxPer} 个号）；` +
    `${topModelCount} 个是同一机型 ${topModel}；${labeled} 个带模拟器 / 群控 / 多开类标签`;
  const metrics = { accounts: regs.length, devices: counts.size, sharedAccounts: shared, sharedShare: round(sharedShare), maxAccountsPerDevice: maxPer, groupDeviceLabels: labeled, topModel, topModelCount };
  if (sharedShare >= 0.5 || labelShare >= 0.5) return { type: "DEVICE", direction: "SUSPICIOUS", summary, metrics };
  if (regs.length > 0 && sharedShare <= 0.1 && labeled === 0) return { type: "DEVICE", direction: "BENIGN", summary: `${summary}（一人一机）`, metrics };
  return { type: "DEVICE", direction: "NEUTRAL", summary, metrics };
}

function gangFact(accounts: BatchAccount[], gangs: Map<string, { size: number; firstSeenAtMs: number }>, nowMs: number): RiskEvidenceFact {
  const ids = new Map<string, number>();
  for (const a of accounts) {
    const g = activeProfile(a)?.gangId;
    if (g) ids.set(g, (ids.get(g) ?? 0) + 1);
  }
  const linked = [...ids.values()].reduce((a, b) => a + b, 0);
  const share = accounts.length ? linked / accounts.length : 0;
  const [topGang, topCount] = [...ids.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  const info = topGang ? gangs.get(topGang) : undefined;
  const metrics = { linkedAccounts: linked, gangs: ids.size, share: round(share), topGang, topGangSize: info?.size ?? null, topGangAgeDays: info ? round((nowMs - info.firstSeenAtMs) / DAY, 1) : null };
  if (linked === 0) return { type: "GANG_LINK", direction: "NEUTRAL", summary: "批次账号和中台已知团伙没有关联", metrics };
  const age = info ? `，团伙 ${Math.round((nowMs - info.firstSeenAtMs) / DAY)} 天前首次识别、规模 ${info.size}` : "";
  const summary = `${linked} 个账号（${pct(share)}）被中台关联到 ${ids.size} 个团伙，最多的是 ${topGang}（${topCount} 个）${age}`;
  return { type: "GANG_LINK", direction: share >= 0.3 ? "SUSPICIOUS" : "NEUTRAL", summary, metrics };
}

function timingFact(accounts: BatchAccount[]): RiskEvidenceFact {
  const drawers = accounts.filter((a) => a.draws && a.draws.draws > 0).map((a) => a.draws!);
  if (drawers.length === 0) return { type: "TIMING", direction: "NEUTRAL", summary: "批次账号在窗口内没有抽奖", metrics: { drawers: 0 } };
  const countFreq = new Map<number, number>();
  for (const d of drawers) countFreq.set(d.draws, (countFreq.get(d.draws) ?? 0) + 1);
  const [modeCount, modeFreq] = [...countFreq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]!;
  const modeShare = modeFreq / drawers.length;
  const gaps = drawers.flatMap((d) => d.gapsMs);
  const gapMedian = median(gaps);
  const gapCv = cv(gaps);
  const firstSpanSec = (Math.max(...drawers.map((d) => d.firstDrawAtMs)) - Math.min(...drawers.map((d) => d.firstDrawAtMs))) / 1000;
  const metrics = { drawers: drawers.length, modeDraws: modeCount, modeShare: round(modeShare), gapMedianMs: Math.round(gapMedian), gapCv: round(gapCv), firstDrawSpanSec: round(firstSpanSec, 1) };
  const head = `${drawers.length} 个账号，${modeFreq} 个正好各抽 ${modeCount} 次；连抽间隔中位数 ${Math.round(gapMedian)} 毫秒、变异系数 ${gapCv.toFixed(2)}；首抽集中在 ${Math.round(firstSpanSec)} 秒内`;
  const machine = (modeShare >= 0.8 && modeCount >= 3 && drawers.length >= 5) || (gaps.length >= 10 && gapCv <= 0.15 && gapMedian <= 1500);
  if (machine) return { type: "TIMING", direction: "SUSPICIOUS", summary: `${head}（机械连抽）`, metrics };
  if (countFreq.size >= 2 && gapCv > 0.3) return { type: "TIMING", direction: "BENIGN", summary: `${head}（次数和节奏各不相同）`, metrics };
  return { type: "TIMING", direction: "NEUTRAL", summary: head, metrics };
}

function acquisitionFact(accounts: BatchAccount[], plans: { planId: string; owner: string }[]): RiskEvidenceFact {
  const known = new Map(plans.map((p) => [p.planId, p]));
  const planned = accounts.filter((a) => a.registration?.planId && known.has(a.registration.planId)).map((a) => a.registration!);
  const withChannel = accounts.filter((a) => a.registration?.channelCode).length;
  const planShare = accounts.length ? planned.length / accounts.length : 0;
  if (planShare < 0.5) {
    return {
      type: "ACQUISITION",
      direction: "NEUTRAL",
      summary: `批次里 ${planned.length} 个账号在报备的拉新计划里（${withChannel} 个有渠道码），大部分不属于任何拉新计划`,
      metrics: { planShare: round(planShare), planned: planned.length, withChannel },
    };
  }
  const devices = new Map<string, number>();
  for (const r of planned) devices.set(r.deviceId, (devices.get(r.deviceId) ?? 0) + 1);
  const n = planned.length;
  const sms = planned.filter((r) => r.phoneKind === "SMS_PLATFORM" || r.phoneKind === "VIRTUAL").length / n;
  const variant = planned.filter((r) => r.addressVariant > 0).length / n;
  const inactive = planned.filter((r) => r.activeDays7d === 0).length / n;
  const sharedDev = planned.filter((r) => devices.get(r.deviceId)! >= 2).length / n;
  const plan = known.get(planned[0]!.planId!)!;
  const metrics = { planShare: round(planShare), planned: n, planId: plan.planId, owner: plan.owner, smsShare: round(sms), addressVariantShare: round(variant), inactiveShare: round(inactive), sharedDeviceShare: round(sharedDev) };
  const summary =
    `${n} 个账号（${pct(planShare)}）来自报备的拉新计划 ${plan.planId}（负责人：${plan.owner}）；` +
    `接码 / 虚拟号 ${pct(sms)}，地址变形 ${pct(variant)}，注册后 7 天没用过 ${pct(inactive)}，共用设备 ${pct(sharedDev)}`;
  if (sms >= 0.5 || (variant >= 0.3 && inactive >= 0.5) || sharedDev >= 0.5) return { type: "ACQUISITION", direction: "SUSPICIOUS", summary: `${summary}（像刷量）`, metrics };
  if (sms <= 0.1 && inactive <= 0.3 && sharedDev <= 0.1) return { type: "ACQUISITION", direction: "BENIGN", summary: `${summary}（像正常地推）`, metrics };
  return { type: "ACQUISITION", direction: "NEUTRAL", summary, metrics };
}

function networkFact(accounts: BatchAccount[]): RiskEvidenceFact {
  const segs = new Map<string, number>();
  for (const a of accounts) if (a.registration?.ipSegment) segs.set(a.registration.ipSegment, (segs.get(a.registration.ipSegment) ?? 0) + 1);
  const [top, cnt] = [...segs.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["-", 0];
  const share = accounts.length ? cnt / accounts.length : 0;
  // 同 IP、同区域不算证据（地推摆摊本来就是一个 Wi-Fi），只作为网络类背景
  return {
    type: "NETWORK",
    direction: "NEUTRAL",
    summary: `${segs.size} 个 IP 段，最多的 ${top} 有 ${cnt} 个账号（${pct(share)}）；同网络不单独作为作弊证据`,
    metrics: { segments: segs.size, topSegment: top, topShare: round(share) },
  };
}

function profileFact(accounts: BatchAccount[], nowMs: number): RiskEvidenceFact {
  const flagged = accounts.map(activeProfile).filter((p): p is NonNullable<BatchAccount["profile"]> => p !== null);
  if (flagged.length === 0) return { type: "PROFILE", direction: "NEUTRAL", summary: "批次账号在中台都没有营销场景的有效画像", metrics: { flagged: 0 } };
  const netOnly = flagged.filter((p) => networkOnly(p.labels)).length;
  const group = flagged.filter((p) => hasGroupLabel(p.labels)).length;
  const recent = flagged.filter((p) => p.updatedAtMs >= nowMs - 30 * MIN).length;
  const versions = new Map<string, number>();
  for (const p of flagged) versions.set(p.strategyVersion ?? "-", (versions.get(p.strategyVersion ?? "-") ?? 0) + 1);
  const [ver, verCount] = [...versions.entries()].sort((a, b) => b[1] - a[1])[0]!;
  const levels = new Map<string, number>();
  for (const p of flagged) levels.set(p.level, (levels.get(p.level) ?? 0) + 1);
  const levelText = [...levels.entries()].map(([l, c]) => `${l} ${c}`).join("、");
  const summary =
    `${flagged.length} 个账号有中台画像（${levelText}）：${group} 个带团伙或群控类标签，${netOnly} 个只有网络类标签；` +
    `${verCount} 个出自策略版本 ${ver}，${recent} 个是最近 30 分钟内新标的`;
  const metrics = { flagged: flagged.length, groupLabels: group, networkOnly: netOnly, recent30m: recent, topVersion: ver, topVersionCount: verCount };
  if (flagged.length >= 3 && group / flagged.length >= 0.5) return { type: "PROFILE", direction: "SUSPICIOUS", summary, metrics };
  if (flagged.length >= 3 && netOnly / flagged.length >= 0.7) return { type: "PROFILE", direction: "BENIGN", summary: `${summary}（只因网络被标，按规则不处置）`, metrics };
  return { type: "PROFILE", direction: "NEUTRAL", summary, metrics };
}

function winRateFact(accounts: BatchAccount[], population: { draws: number; highValueWins: number }): RiskEvidenceFact {
  const draws = accounts.reduce((s, a) => s + (a.draws?.draws ?? 0), 0);
  const wins = accounts.reduce((s, a) => s + (a.draws?.highValueWins ?? 0), 0);
  if (population.draws < 20 || draws === 0) {
    return { type: "WIN_RATE", direction: "NEUTRAL", summary: `批次抽奖 ${draws} 次、高价值 ${wins} 次；其余账号的抽奖不足 20 次，没有可比的基线`, metrics: { draws, wins, baselineDraws: population.draws } };
  }
  const p0 = Math.max(population.highValueWins / population.draws, 0.01);
  const rate = wins / draws;
  const ratio = rate / p0;
  const pValue = binomialUpperTail(draws, wins, p0);
  const metrics = { draws, wins, rate: round(rate), baselineRate: round(p0), ratio: round(ratio, 2), pValue: Number(pValue.toPrecision(3)), baselineDraws: population.draws };
  const summary = `批次抽奖 ${draws} 次，高价值奖品中了 ${wins} 次（${pct(rate)}）；其余账号 ${population.draws} 次里高价值率 ${pct(p0)}；倍数 ${ratio.toFixed(1)}，二项检验 p = ${pValue.toPrecision(2)}`;
  if (pValue < 0.01 && ratio >= 2 && wins >= 3) return { type: "WIN_RATE", direction: "SUSPICIOUS", summary: `${summary}（显著偏高）`, metrics };
  if (ratio <= 1.5) return { type: "WIN_RATE", direction: "BENIGN", summary: `${summary}（和其他人一样）`, metrics };
  return { type: "WIN_RATE", direction: "NEUTRAL", summary, metrics };
}

// 研判第 2 步：对整个批次统一计算，写进证据库；工具按批次返回聚合结果，不把账号明细交给模型
export function baseRiskEvidence(input: {
  accounts: BatchAccount[];
  // 时间窗里批次以外的账号的抽奖（中奖率基线）
  population: { draws: number; highValueWins: number };
  // 和时间窗有交集的拉新计划
  plans: { planId: string; owner: string }[];
  gangs?: Map<string, { size: number; firstSeenAtMs: number }>;
  nowMs: number;
}): RiskEvidenceFact[] {
  const a = input.accounts;
  return [
    registrationFact(a, input.nowMs),
    deviceFact(a),
    gangFact(a, input.gangs ?? new Map(), input.nowMs),
    timingFact(a),
    acquisitionFact(a, input.plans),
    winRateFact(a, input.population),
    profileFact(a, input.nowMs),
    networkFact(a),
  ];
}

// ---------- 3. 处置名单和允许的动作 ----------

export function allowedActions(verdict: RiskVerdictName): RiskActionName[] {
  switch (verdict) {
    case "GANG_REENTRY":
      return ["ADD_TO_RISK_LIST", "ADJUST_POLICY"];
    case "ACQUISITION_FRAUD":
      return ["ADD_TO_RISK_LIST"];
    // 配置漏洞自动联动 RCA；画像够格的风险账号也可以进名单
    case "CONFIG_LOOPHOLE":
      return ["LINK_RCA", "ADD_TO_RISK_LIST"];
    default:
      return [];
  }
}

// 单个中高风险账号不处置：入选的必须有群体证据（和批次账号共用设备、属于中台团伙），
// 或者画像本身够格（中高以上 + 团伙 / 群控类标签）。只因网络被标、只因信用低被标的不入选
export function selectActionMembers(verdict: RiskVerdictName, accounts: BatchAccount[]): { members: string[]; reasons: Record<string, string> } {
  if (!allowedActions(verdict).includes("ADD_TO_RISK_LIST")) return { members: [], reasons: {} };
  const counts = deviceCounts(accounts);
  const reasons: Record<string, string> = {};
  for (const a of accounts) {
    const p = activeProfile(a);
    const eligible = p !== null && isRiskAccount(p.level, p.labels) && hasGroupLabel(p.labels);
    if (verdict === "CONFIG_LOOPHOLE") {
      if (eligible) reasons[a.userId] = `中台 ${p.level} · ${p.labels.filter((l) => l.startsWith("GANG.") || GROUP_DEVICE_LABELS.has(l)).join("、")}`;
      continue;
    }
    const peers = a.registration ? counts.get(a.registration.deviceId)! - 1 : 0;
    if (peers > 0) reasons[a.userId] = `与 ${peers} 个批次账号共用设备 ${a.registration!.deviceId}`;
    else if (p?.gangId) reasons[a.userId] = `中台团伙 ${p.gangId} 成员`;
    else if (eligible) reasons[a.userId] = `中台 ${p.level} · ${p.labels.filter((l) => l.startsWith("GANG.") || GROUP_DEVICE_LABELS.has(l)).join("、")}`;
  }
  const members = Object.keys(reasons).sort();
  return { members, reasons };
}

// ---------- 4. 输出校验、置信度、紧急程度 ----------

export function validateRiskVerdict(verdict: RiskVerdictName, cited: string[], evidence: (RiskEvidenceFact & { evidenceId: string })[]): string[] {
  const issues: string[] = [];
  const byId = new Map(evidence.map((e) => [e.evidenceId, e]));
  for (const id of cited) if (!byId.has(id)) issues.push(`引用的证据 ${id} 不存在`);
  const refs = cited.map((id) => byId.get(id)).filter((e): e is RiskEvidenceFact & { evidenceId: string } => e !== undefined);
  const susTypes = new Set(refs.filter((e) => e.direction === "SUSPICIOUS").map((e) => e.type));
  const planned = (e: RiskEvidenceFact) => e.type === "ACQUISITION" && Number(e.metrics["planShare"] ?? 0) >= 0.5;
  // 中奖率显著偏高：同样的概率不该抽出更高的中奖率，团伙 / 拉新结论都不对
  if ((verdict === "GANG_REENTRY" || verdict === "ACQUISITION_NORMAL" || verdict === "ACQUISITION_FRAUD") && evidence.some((e) => e.type === "WIN_RATE" && e.direction === "SUSPICIOUS")) {
    issues.push("批次的高价值中奖率显著偏高：同样的概率不该抽出更高的中奖率，应判配置漏洞");
  }
  switch (verdict) {
    case "GANG_REENTRY":
      if (susTypes.size < 3) issues.push(`团伙换号至少要 3 类指向作弊的独立证据，现在 ${susTypes.size} 类（${[...susTypes].join("、") || "无"}）`);
      else if ([...susTypes].every((t) => t === "NETWORK")) issues.push("团伙换号的证据不能全是网络类");
      // "换号回来"：必须能关联到中台已知的团伙
      if (!refs.some((e) => e.type === "GANG_LINK" && e.direction === "SUSPICIOUS")) issues.push("团伙换号必须引用指向中台已知团伙的团伙关联证据");
      // 批次大部分在报备的拉新计划里：是拉新的问题（正常还是刷量），要走拉新类结论，处置也要计划负责人会签
      if (evidence.some((e) => planned(e))) issues.push("批次大部分在报备的拉新计划里，应判正常拉新或地推刷量，不能判团伙换号");
      break;
    case "ACQUISITION_NORMAL":
      if (!refs.some((e) => planned(e))) issues.push("拉新结论必须引用注册归因证据（批次大部分在报备的拉新计划里）");
      if (evidence.some((e) => e.type === "ACQUISITION" && e.direction === "SUSPICIOUS")) issues.push("注册归因证据指向地推刷量，不能判为正常拉新");
      break;
    case "ACQUISITION_FRAUD":
      if (!refs.some((e) => planned(e))) issues.push("拉新结论必须引用注册归因证据（批次大部分在报备的拉新计划里）");
      if (!refs.some((e) => e.direction === "SUSPICIOUS" && ["ACQUISITION", "DEVICE", "REGISTRATION", "TIMING"].includes(e.type))) issues.push("地推刷量至少要一条指向刷量的设备、注册、节奏或归因证据");
      break;
    case "CONFIG_LOOPHOLE":
      if (!refs.some((e) => e.type === "WIN_RATE" && e.direction === "SUSPICIOUS")) issues.push("配置漏洞必须引用中奖率显著偏高的证据");
      break;
    default:
      break;
  }
  return issues;
}

// 置信度：引用的证据里，支持这个结论的独立证据类型数（网络类不计）；≥ 4 类 high，3 类 medium，否则 low
export function riskConfidence(verdict: RiskVerdictName, cited: RiskEvidenceFact[]): "high" | "medium" | "low" {
  if (verdict === "INCONCLUSIVE") return "low";
  const want: RiskDirectionName = verdict === "ACQUISITION_NORMAL" ? "BENIGN" : "SUSPICIOUS";
  const types = new Set(cited.filter((e) => e.direction === want && e.type !== "NETWORK").map((e) => e.type));
  return types.size >= 4 ? "high" : types.size === 3 ? "medium" : "low";
}

// 紧急程度（和置信度是两回事）：损失来得有多快
export function riskUrgency(input: {
  verdict: RiskVerdictName;
  // 是不是由三个活动信号之一触发的
  triggered: boolean;
  // 高价值奖品：总库存、剩余、最近 10 分钟被抽走的数量
  highValue: { total: number; remaining: number; wonLast10m: number } | null;
  batchHighValueWins: number;
}): { urgency: "P0" | "P1" | "P2"; reason: string } {
  if (input.verdict === "INCONCLUSIVE" || input.verdict === "ACQUISITION_NORMAL") return { urgency: "P2", reason: "结论不需要处置，只观察，进日报" };
  const hv = input.highValue;
  if (hv && hv.total > 0 && hv.wonLast10m > 0) {
    const minutesLeft = hv.remaining / (hv.wonLast10m / 10);
    const share = input.batchHighValueWins / hv.total;
    if (minutesLeft <= 30 && share > 0.1) {
      return { urgency: "P0", reason: `高价值奖品剩 ${hv.remaining}，按最近 10 分钟的速度约 ${Math.round(minutesLeft)} 分钟抽完；这批拿走了 ${pct(share)} 的高价值库存` };
    }
    return {
      urgency: "P1",
      reason: `${input.triggered ? "触发了活动信号；" : ""}高价值奖品按当前速度约 ${Math.round(minutesLeft)} 分钟抽完，这批拿走 ${pct(share)}，不满足 P0`,
    };
  }
  return { urgency: "P1", reason: `${input.triggered ? "触发了活动信号" : "需要处置"}；最近 10 分钟没有高价值库存消耗，不满足 P0` };
}

// 审批时限：P0 10 分钟、P1 30 分钟、P2 24 小时
export function approvalDeadlineMs(urgency: "P0" | "P1" | "P2"): number {
  return urgency === "P0" ? 10 * MIN : urgency === "P1" ? 30 * MIN : DAY;
}
