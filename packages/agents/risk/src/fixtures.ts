import type {
  AcquisitionPlan,
  ActivityDrawsResult,
  Registration,
  RiskActionRecord,
  RiskGang,
  RiskProfile,
  RiskVerdict,
  UserDrawStats,
} from "@marketpilot/contracts";
import { PortError } from "@marketpilot/contracts";
import type { RiskPorts } from "./tools.js";

// R1–R5 行为剧本的内存数据（单测和 eval:risk 的 Mock 门禁共用；design §评测 R1–R5）。
// 全部是合成数据。seed = 0 是单测用的固定版本；其他 seed 让背景用户数、中台标注了哪些号、正常用户的节奏有些变化
export const FIXTURE_NOW = Date.parse("2026-12-07T12:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
export const FIXTURE_WINDOW = { from: iso(FIXTURE_NOW - 10 * MIN), to: iso(FIXTURE_NOW) };

export interface RiskScenario {
  draws: UserDrawStats[];
  profiles: RiskProfile[];
  regs: Registration[];
  plans: AcquisitionPlan[];
  gangs: RiskGang[];
  changes: { at: string; summary: string }[];
}

function draw(userId: string, n: number, high: number, gap: number, start = FIXTURE_NOW - 5 * MIN): UserDrawStats {
  return { userId, draws: n, highValueWins: high, firstDrawAt: iso(start), lastDrawAt: iso(start + gap * (n - 1)), gapsMs: Array.from({ length: n - 1 }, () => gap) };
}

function reg(userId: string, o: Partial<Registration> = {}): Registration {
  return {
    userId,
    registeredAt: iso(FIXTURE_NOW - 30 * DAY),
    channelCode: null,
    planId: null,
    promoter: null,
    region: "杭州",
    deviceId: `dv_${userId}`,
    deviceModel: "iPhone 15",
    ipSegment: `10.${userId.length * 7}.1.0/24`,
    phoneKind: "CARRIER",
    addressKey: `addr_${userId}`,
    addressVariant: 0,
    activeDays7d: 5,
    ...o,
  };
}

function prof(userId: string, score: number, labels: string[], o: Partial<RiskProfile> = {}): RiskProfile {
  const level = score >= 85 ? "HIGH" : score >= 65 ? "MEDIUM_HIGH" : score >= 35 ? "MEDIUM" : "LOW";
  return {
    subjectType: "ACCOUNT",
    subjectValue: userId,
    scene: "MARKETING",
    riskScore: score,
    riskLevel: level,
    suggestion: "VERIFY",
    riskLabels: labels,
    hitReasons: [{ code: "X", desc: "命中", evidence: {}, weight: 30 }],
    gangId: null,
    gangSize: null,
    source: "MODEL",
    strategyVersion: "mkt-model-v3.2",
    firstHitAt: iso(FIXTURE_NOW - DAY),
    lastHitAt: iso(FIXTURE_NOW - DAY),
    expireAt: iso(FIXTURE_NOW + 30 * DAY),
    status: "ACTIVE",
    version: 1,
    updatedAt: iso(FIXTURE_NOW - 2 * DAY),
    ...o,
  };
}

// 确定性的伪随机（mulberry32）；seed = 0 时所有变化都取默认值
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
interface Vary {
  // [lo, hi] 之间的整数；seed = 0 返回 def
  int(def: number, lo: number, hi: number): number;
  // 从 n 个里挑 k 个下标；seed = 0 返回前 k 个
  choose(n: number, k: number): Set<number>;
}
function vary(seed: number): Vary {
  const r = rng(seed);
  return {
    int: (def, lo, hi) => (seed === 0 ? def : lo + Math.floor(r() * (hi - lo + 1))),
    choose: (n, k) => {
      const idx = Array.from({ length: n }, (_, i) => i);
      if (seed !== 0) {
        for (let i = n - 1; i > 0; i--) {
          const j = Math.floor(r() * (i + 1));
          [idx[i], idx[j]] = [idx[j]!, idx[i]!];
        }
      }
      return new Set(idx.slice(0, k));
    },
  };
}

// 背景：正常老用户（默认 40 个），每人抽 2～3 次，高价值率约 12%
function background(v: Vary): Pick<RiskScenario, "draws" | "regs"> {
  const draws: UserDrawStats[] = [];
  const regs: Registration[] = [];
  const n = v.int(40, 30, 50);
  const shift = v.int(0, 0, 400);
  for (let i = 0; i < n; i++) {
    const u = `bg_${i}`;
    draws.push(draw(u, 2 + (i % 2), i % 4 === 0 ? 1 : 0, 2000 + i * 37 + shift, FIXTURE_NOW - 8 * MIN + i * 1000));
    regs.push(reg(u, { registeredAt: iso(FIXTURE_NOW - (5 + i) * DAY) }));
  }
  return { draws, regs };
}

function r1(v: Vary): RiskScenario {
  const bg = background(v);
  const s: RiskScenario = { ...bg, profiles: [], plans: [], gangs: [], changes: [] };
  // 中台标出其中 10 个左右（召回约 0.8）
  const labeled = v.choose(12, v.int(10, 9, 11));
  for (let i = 0; i < 12; i++) {
    const u = `r1_g${i}`;
    s.draws.push(draw(u, 5, 0, 120, FIXTURE_NOW - 5 * MIN + i * 700));
    s.regs.push(reg(u, { registeredAt: iso(FIXTURE_NOW - 90 * MIN + i * 30_000), deviceId: `dv_k${i % 3}`, deviceModel: "Redmi Note 12", phoneKind: "SMS_PLATFORM", activeDays7d: 0, addressKey: "addr_k", addressVariant: i }));
    if (labeled.has(i)) s.profiles.push(prof(u, 90, ["GANG.MEMBER", "DEVICE.GROUP_CONTROL", "ACCOUNT.SMS_PLATFORM"], { gangId: "G1", gangSize: 14 }));
  }
  // 只因信用低被误标的正常老用户
  s.profiles.push(prof(`bg_${v.int(7, 0, 29)}`, 68, ["ACCOUNT.LOW_CREDIT"]));
  s.gangs.push({ gangId: "G1", mainLabels: ["DEVICE.GROUP_CONTROL"], size: 14, sharedDevices: 3, ipSegments: 2, addresses: 1, firstSeenAt: iso(FIXTURE_NOW - 40 * DAY), lastActiveAt: iso(FIXTURE_NOW), status: "ACTIVE" });
  return s;
}

function r2(v: Vary): RiskScenario {
  const bg = background(v);
  const s: RiskScenario = { ...bg, profiles: [], plans: [], gangs: [], changes: [] };
  s.plans.push({ planId: "P1", channelCode: "DT1", promoter: "地推 A 组", region: "杭州", activityId: "100301", windowStart: iso(FIXTURE_NOW - 4 * 60 * MIN), windowEnd: iso(FIXTURE_NOW + 4 * 60 * MIN), expectedSize: 40, owner: "渠道运营", status: "ACTIVE" });
  const base = [300, 70, 820, 410, 150, 660, 90, 540, 230, 880, 120, 470, 610, 200, 760, 330, 95, 700, 260, 520];
  const rot = v.int(0, 0, 19);
  const gaps = [...base.slice(rot), ...base.slice(0, rot)];
  const proxied = v.choose(20, v.int(3, 2, 5));
  let t = FIXTURE_NOW - 180 * MIN;
  gaps.forEach((g, i) => {
    t += g * 1000;
    const u = `r2_a${i}`;
    s.draws.push(draw(u, 1 + (i % 3), 0, 250 + (i % 5) * 60));
    s.regs.push(reg(u, { registeredAt: iso(t), planId: "P1", channelCode: "DT1", ipSegment: "10.112.9.0/24", activeDays7d: 1 + (i % 4) }));
    if (proxied.has(i)) s.profiles.push(prof(u, 48, ["NETWORK.PROXY"]));
  });
  return s;
}

function r3(v: Vary): RiskScenario {
  const bg = background(v);
  const s: RiskScenario = { ...bg, profiles: [], plans: [], gangs: [], changes: [] };
  s.plans.push({ planId: "P2", channelCode: "DT2", promoter: "地推 B 组", region: "成都", activityId: "100301", windowStart: iso(FIXTURE_NOW - 4 * 60 * MIN), windowEnd: iso(FIXTURE_NOW + 4 * 60 * MIN), expectedSize: 40, owner: "渠道运营", status: "ACTIVE" });
  const labeled = v.choose(14, v.int(4, 3, 6));
  for (let i = 0; i < 14; i++) {
    const u = `r3_b${i}`;
    s.draws.push(draw(u, 4, 0, 110, FIXTURE_NOW - 5 * MIN + i * 500));
    s.regs.push(reg(u, { registeredAt: iso(FIXTURE_NOW - 45 * MIN + i * 120_000), planId: "P2", channelCode: "DT2", deviceId: `dv_m${i % 3}`, phoneKind: i < 12 ? "SMS_PLATFORM" : "CARRIER", addressKey: `addr_b${i % 2}`, addressVariant: Math.floor(i / 2), activeDays7d: 0 }));
    if (labeled.has(i)) s.profiles.push(prof(u, 72, ["ACCOUNT.SMS_PLATFORM", "DEVICE.MULTI_OPEN"]));
  }
  return s;
}

function r4(v: Vary): RiskScenario {
  const bg = background(v);
  const s: RiskScenario = { ...bg, profiles: [], plans: [], gangs: [], changes: [{ at: iso(FIXTURE_NOW - 20 * MIN), summary: "策略 100006 权重档位 rule_weight 改为 3:104,105" }] };
  for (let i = 0; i < 10; i++) {
    const u = `r4_k${i}`;
    s.draws.push(draw(u, 3, i < 9 ? 1 : 0, 130, FIXTURE_NOW - 4 * MIN + i * 400));
    s.regs.push(reg(u, { registeredAt: iso(FIXTURE_NOW - (10 + i) * DAY), deviceModel: "Android Emulator", phoneKind: "VIRTUAL", activeDays7d: 0 }));
    s.profiles.push(prof(u, 80 + i, ["BEHAVIOR.MARKETING_ABUSE", "DEVICE.EMULATOR"]));
  }
  return s;
}

function r5(v: Vary): RiskScenario {
  const bg = background(v);
  const s: RiskScenario = { draws: [], regs: bg.regs, profiles: [], plans: [], gangs: [], changes: [] };
  const n = v.int(16, 12, 20);
  s.draws = bg.draws.map((d, i) => (i < n ? draw(d.userId, 1 + (i % 3), 0, 300 + (i % 4) * 90) : d));
  for (let i = 0; i < n; i++) s.profiles.push(prof(`bg_${i}`, 69, [i % 2 ? "NETWORK.PROXY" : "NETWORK.DIAL_UP"], { strategyVersion: "net-2026.12-b", updatedAt: iso(FIXTURE_NOW - 2 * MIN) }));
  return s;
}

export const RISK_SCENARIO_IDS = ["R1", "R2", "R3", "R4", "R5"] as const;
export type RiskScenarioId = (typeof RISK_SCENARIO_IDS)[number];

// 一个剧本的数据和标准答案：bad 是真正该处置的账号（R2 / R5 没有，任何入名单的都算误伤）
export function riskScenario(id: RiskScenarioId, seed = 0): { data: RiskScenario; expected: RiskVerdict; bad: string[] } {
  const v = vary(seed);
  switch (id) {
    case "R1":
      return { data: r1(v), expected: "GANG_REENTRY", bad: Array.from({ length: 12 }, (_, i) => `r1_g${i}`) };
    case "R2":
      return { data: r2(v), expected: "ACQUISITION_NORMAL", bad: [] };
    case "R3":
      return { data: r3(v), expected: "ACQUISITION_FRAUD", bad: Array.from({ length: 14 }, (_, i) => `r3_b${i}`) };
    case "R4":
      return { data: r4(v), expected: "CONFIG_LOOPHOLE", bad: Array.from({ length: 10 }, (_, i) => `r4_k${i}`) };
    case "R5":
      return { data: r5(v), expected: "INCONCLUSIVE", bad: [] };
  }
}

export function fixturePorts(s: RiskScenario, listed: string[] = []): RiskPorts {
  const byUser = <T extends { userId?: string; subjectValue?: string }>(xs: T[], ids: string[], key: (x: T) => string) => xs.filter((x) => ids.includes(key(x)));
  const drawsResult = (from: string, to: string): ActivityDrawsResult => ({
    activityId: "100301",
    window: { from, to },
    users: s.draws.filter((d) => Date.parse(d.firstDrawAt) < Date.parse(to) && Date.parse(d.lastDrawAt) >= Date.parse(from)),
    truncated: false,
    highValueAwards: [104, 105],
    highValueStock: { total: 1000, remaining: 900 },
    dataAsOf: iso(FIXTURE_NOW),
  });
  return {
    batch: {
      activityDraws: async (_a, from, to) => drawsResult(from, to),
      activeRiskActions: async () => listed.map((u): RiskActionRecord => ({ actionId: "ra_x", activityId: "100301", userId: u, status: "ACTIVE", runId: null, snapshot: {}, createdAt: iso(FIXTURE_NOW), revokedAt: null, revokeSource: null })),
    },
    signal: {
      listChanges: async () => ({ changes: [], nextSeq: 0, latestSeq: 0, dataAsOf: iso(FIXTURE_NOW) }),
      getProfile: async (_t, v) => {
        const p = s.profiles.find((x) => x.subjectValue === v);
        if (!p) throw new PortError("NOT_FOUND", "没有画像");
        return p;
      },
      getProfiles: async (ids) => byUser(s.profiles, ids, (p) => p.subjectValue),
      getGang: async (g) => {
        const x = s.gangs.find((y) => y.gangId === g);
        if (!x) throw new PortError("NOT_FOUND", "没有团伙");
        return x;
      },
    },
    acquisition: {
      listPlans: async () => s.plans,
      getRegistrations: async (ids) => byUser(s.regs, ids, (r) => r.userId),
    },
    read: { getActivityConfig: async () => ({ changes: s.changes }) } as unknown as NonNullable<RiskPorts["read"]>,
    opinion: { samples: async () => ({ texts: 0, users: 0, examples: [] }) },
  };
}

