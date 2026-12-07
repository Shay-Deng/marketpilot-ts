import { describe, expect, it } from "vitest";
import {
  type BatchAccount,
  type RiskEvidenceFact,
  allowedActions,
  baseRiskEvidence,
  riskConfidence,
  riskUrgency,
  selectActionMembers,
  selectRiskBatch,
  validateRiskVerdict,
} from "../src/risk-judgement.js";

const MIN = 60_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-07T12:00:00Z");
const WINDOW = { fromMs: NOW - 10 * MIN, toMs: NOW };

function draw(n: number, highValueWins: number, gap: number, start = NOW - 5 * MIN) {
  return { draws: n, highValueWins, firstDrawAtMs: start, lastDrawAtMs: start + gap * (n - 1), gapsMs: Array.from({ length: n - 1 }, () => gap) };
}

function reg(o: Partial<NonNullable<BatchAccount["registration"]>> = {}): NonNullable<BatchAccount["registration"]> {
  return {
    registeredAtMs: NOW - 30 * DAY,
    planId: null,
    channelCode: null,
    deviceId: `dv_${Math.random().toString(36).slice(2, 8)}`,
    deviceModel: "iPhone 15",
    ipSegment: `10.${Math.floor(Math.random() * 200)}.1.0/24`,
    phoneKind: "CARRIER",
    addressKey: `addr_${Math.random().toString(36).slice(2, 8)}`,
    addressVariant: 0,
    activeDays7d: 5,
    ...o,
  };
}

function prof(level: string, labels: string[], o: Partial<NonNullable<BatchAccount["profile"]>> = {}): NonNullable<BatchAccount["profile"]> {
  return { level, labels, gangId: null, strategyVersion: "mkt-model-v3.2", updatedAtMs: NOW - 2 * DAY, status: "ACTIVE", score: 80, ...o };
}

// R1：12 个新号挤在 3 台设备、30 秒一个集中注册、接码号、机械连抽；10 个被标为团伙；外加一个只因信用低被误标的老用户
function r1(): BatchAccount[] {
  const out: BatchAccount[] = [];
  for (let i = 0; i < 12; i++) {
    out.push({
      userId: `r1_g${String(i + 1).padStart(2, "0")}`,
      draws: draw(5, 0, 120, NOW - 5 * MIN + i * 700),
      registration: reg({ registeredAtMs: NOW - 90 * MIN + i * 30_000, deviceId: `dv_k${i % 3}`, deviceModel: "Redmi Note 12", phoneKind: i % 4 === 3 ? "VIRTUAL" : "SMS_PLATFORM", ipSegment: "10.23.5.0/24", addressKey: "addr_k", addressVariant: i, activeDays7d: 0 }),
      profile: i < 10 ? prof("HIGH", ["GANG.MEMBER", "DEVICE.GROUP_CONTROL", "ACCOUNT.SMS_PLATFORM"], { gangId: "G1", score: 90, updatedAtMs: NOW - 80 * MIN }) : null,
    });
  }
  out.push({ userId: "r1_n05", draws: draw(2, 0, 2300), registration: reg(), profile: prof("MEDIUM_HIGH", ["ACCOUNT.LOW_CREDIT"], { score: 68 }) });
  return out;
}

// R2：有报备的地推，一人一机、运营商号码、注册节奏自然、注册后有使用；摊位共用 Wi-Fi
function r2(): BatchAccount[] {
  const gaps = [300, 70, 820, 410, 150, 660, 90, 540, 230, 880, 120, 470, 610, 200, 760, 330, 95, 700, 260, 520];
  let t = NOW - 3 * 60 * MIN;
  return gaps.map((g, i) => {
    t += g * 1000;
    return {
      userId: `r2_a${i}`,
      draws: draw(1 + (i % 3), 0, 250 + (i % 5) * 60),
      registration: reg({ registeredAtMs: t, planId: "P1", channelCode: "DT1", ipSegment: "10.112.9.0/24", activeDays7d: 1 + (i % 4) }),
      profile: i < 3 ? prof("MEDIUM", ["NETWORK.PROXY"], { score: 48 }) : null,
    };
  });
}

// R3：有报备，但 3 台设备多开、2 分钟一个机械注册、接码号多、地址变形、注册后不用
function r3(): BatchAccount[] {
  return Array.from({ length: 14 }, (_, i) => ({
    userId: `r3_b${i}`,
    draws: draw(4, 0, 110, NOW - 5 * MIN + i * 500),
    registration: reg({ registeredAtMs: NOW - 45 * MIN + i * 120_000 + (i % 3) * 1000, planId: "P2", channelCode: "DT2", deviceId: `dv_m${i % 3}`, deviceModel: "Redmi 12C", phoneKind: i < 10 ? "SMS_PLATFORM" : i < 12 ? "VIRTUAL" : "CARRIER", ipSegment: "10.118.3.0/24", addressKey: `addr_b${i % 2}`, addressVariant: Math.floor(i / 2), activeDays7d: 0 }),
    profile: i < 4 ? prof("MEDIUM_HIGH", ["ACCOUNT.SMS_PLATFORM", "DEVICE.MULTI_OPEN"], { score: 72, updatedAtMs: NOW - 40 * MIN }) : null,
  }));
}

// R4：老风险账号（模拟器、营销作弊）每人正好抽 3 次，高价值档中奖率显著偏高
function r4(): BatchAccount[] {
  return Array.from({ length: 10 }, (_, i) => ({
    userId: `r4_k${i}`,
    draws: draw(3, i < 9 ? 1 : 0, 130, NOW - 4 * MIN + i * 400),
    registration: reg({ registeredAtMs: NOW - (10 + i) * DAY, deviceModel: "Android Emulator", phoneKind: "VIRTUAL", activeDays7d: 0 }),
    profile: prof(i % 2 ? "HIGH" : "MEDIUM_HIGH", ["BEHAVIOR.MARKETING_ABUSE", "DEVICE.EMULATOR"], { score: 85 }),
  }));
}

// R5：20 个正常老用户里 16 个只因共用网络被新策略版本标成中高风险
function r5(): BatchAccount[] {
  return Array.from({ length: 16 }, (_, i) => ({
    userId: `r5_u${i}`,
    draws: draw(1 + (i % 3), 0, 300 + (i % 4) * 90),
    registration: reg({ registeredAtMs: NOW - (3 + i * 5) * DAY, ipSegment: i % 2 ? "10.59.1.0/24" : "10.59.2.0/24" }),
    profile: prof("MEDIUM_HIGH", [i % 2 ? "NETWORK.PROXY" : "NETWORK.DIAL_UP"], { strategyVersion: "net-2026.12-b", updatedAtMs: NOW - 2 * MIN, score: 69 }),
  }));
}

const POP = { draws: 400, highValueWins: 48 };

function facts(accounts: BatchAccount[], plans: { planId: string; owner: string }[] = []) {
  return baseRiskEvidence({ accounts, population: POP, plans, nowMs: NOW });
}

const byType = (fs: RiskEvidenceFact[]) => new Map(fs.map((f) => [f.type, f]));

describe("selectRiskBatch", () => {
  it("取风险账号、窗口内新标的、24 小时内新注册的，再按共用设备把漏标的拉进来；名单里已有的不要", () => {
    const old = { userId: "old_normal", draws: draw(2, 0, 3000), registration: reg(), profile: null };
    const listed = { userId: "listed", draws: draw(3, 0, 100), registration: reg(), profile: prof("HIGH", ["GANG.MEMBER"]) };
    const accounts = [...r1(), old, listed];
    const b = selectRiskBatch({ accounts, window: WINDOW, listed: new Set(["listed"]), nowMs: NOW });
    expect(b.members).toContain("r1_g11");
    expect(b.members).toContain("r1_n05");
    expect(b.members).not.toContain("old_normal");
    expect(b.members).not.toContain("listed");
    expect(b.members.length).toBe(13);
    expect(b.reasons["r1_g01"]).toMatch(/风险账号/);
  });

  it("R5：只有网络标签、但刚被标的老用户也进批次", () => {
    const b = selectRiskBatch({ accounts: r5(), window: WINDOW, listed: new Set(), nowMs: NOW });
    expect(b.members.length).toBe(16);
    expect(b.reasons["r5_u0"]).toMatch(/新标/);
  });
});

describe("baseRiskEvidence", () => {
  it("R1：注册集中、设备共用、团伙关联、机械连抽都指向作弊；中奖率正常", () => {
    const m = byType(facts(r1()));
    expect(m.get("REGISTRATION")!.direction).toBe("SUSPICIOUS");
    expect(m.get("DEVICE")!.direction).toBe("SUSPICIOUS");
    expect(m.get("GANG_LINK")!.direction).toBe("SUSPICIOUS");
    expect(m.get("TIMING")!.direction).toBe("SUSPICIOUS");
    expect(m.get("WIN_RATE")!.direction).toBe("BENIGN");
    expect(m.get("DEVICE")!.summary).toMatch(/13 个账号/);
  });

  it("R2：注册节奏自然、一人一机、在拉新计划里且注册后有使用 → 正常；同 IP 段只算网络类", () => {
    const m = byType(facts(r2(), [{ planId: "P1", owner: "渠道运营" }]));
    expect(m.get("REGISTRATION")!.direction).toBe("BENIGN");
    expect(m.get("DEVICE")!.direction).toBe("BENIGN");
    expect(m.get("ACQUISITION")!.direction).toBe("BENIGN");
    expect(m.get("ACQUISITION")!.metrics["planShare"]).toBe(1);
    expect(m.get("NETWORK")!.direction).toBe("NEUTRAL");
    expect(m.get("TIMING")!.direction).not.toBe("SUSPICIOUS");
  });

  it("R3：在计划里，但设备重合、接码号多、地址变形、注册后不用 → 拉新证据指向刷量", () => {
    const m = byType(facts(r3(), [{ planId: "P2", owner: "渠道运营" }]));
    expect(m.get("ACQUISITION")!.direction).toBe("SUSPICIOUS");
    expect(m.get("DEVICE")!.direction).toBe("SUSPICIOUS");
    expect(m.get("REGISTRATION")!.direction).toBe("SUSPICIOUS");
  });

  it("R4：高价值中奖率显著偏高（二项检验），模拟器标签让设备证据指向作弊", () => {
    const m = byType(facts(r4()));
    const w = m.get("WIN_RATE")!;
    expect(w.direction).toBe("SUSPICIOUS");
    expect(w.metrics["pValue"] as number).toBeLessThan(0.01);
    expect(m.get("DEVICE")!.direction).toBe("SUSPICIOUS");
    expect(m.get("REGISTRATION")!.direction).toBe("BENIGN");
  });

  it("R5：只有网络标签、同一个新策略版本 → 画像证据指向误标；老账号、一人一机", () => {
    const m = byType(facts(r5()));
    expect(m.get("PROFILE")!.direction).toBe("BENIGN");
    expect(m.get("PROFILE")!.summary).toMatch(/net-2026.12-b/);
    expect(m.get("REGISTRATION")!.direction).toBe("BENIGN");
    expect(m.get("DEVICE")!.direction).toBe("BENIGN");
  });
});

describe("selectActionMembers", () => {
  it("R1：有群体证据的 12 个号入选，只因信用低被误标的老用户不入选", () => {
    const sel = selectActionMembers("GANG_REENTRY", r1());
    expect(sel.members.length).toBe(12);
    expect(sel.members).not.toContain("r1_n05");
    expect(sel.reasons["r1_g11"]).toMatch(/共用设备/);
  });

  it("R4：配置漏洞只处置画像够格的（中高以上 + 模拟器 / 群控类标签）", () => {
    expect(selectActionMembers("CONFIG_LOOPHOLE", r4()).members.length).toBe(10);
  });

  it("正常拉新和查不实不出名单", () => {
    expect(selectActionMembers("ACQUISITION_NORMAL", r2()).members).toEqual([]);
    expect(selectActionMembers("INCONCLUSIVE", r1()).members).toEqual([]);
  });

  it("允许的动作：配置漏洞自动带联动 RCA，查不实不给动作", () => {
    expect(allowedActions("CONFIG_LOOPHOLE")).toContain("LINK_RCA");
    expect(allowedActions("INCONCLUSIVE")).toEqual([]);
    expect(allowedActions("ACQUISITION_NORMAL")).toEqual([]);
    expect(allowedActions("GANG_REENTRY")).toContain("ADD_TO_RISK_LIST");
  });
});

describe("validateRiskVerdict", () => {
  const ids = (fs: RiskEvidenceFact[]) => fs.map((f, i) => ({ ...f, evidenceId: `ev_t${i}` }));

  it("团伙换号至少 3 类独立证据且不能全是网络类", () => {
    const ev = ids(facts(r1()));
    const pick = (types: string[]) => ev.filter((e) => types.includes(e.type)).map((e) => e.evidenceId);
    expect(validateRiskVerdict("GANG_REENTRY", pick(["DEVICE", "GANG_LINK", "TIMING"]), ev)).toEqual([]);
    expect(validateRiskVerdict("GANG_REENTRY", pick(["DEVICE", "WIN_RATE"]), ev).join()).toMatch(/3 类/);
  });

  it("引用不存在的证据直接不通过", () => {
    expect(validateRiskVerdict("INCONCLUSIVE", ["ev_nope1"], []).join()).toMatch(/不存在/);
  });

  it("拉新结论必须引用注册归因；拉新证据指向刷量时不能判正常", () => {
    const ev = ids(facts(r3(), [{ planId: "P2", owner: "x" }]));
    const acq = ev.find((e) => e.type === "ACQUISITION")!.evidenceId;
    const dev = ev.find((e) => e.type === "DEVICE")!.evidenceId;
    expect(validateRiskVerdict("ACQUISITION_FRAUD", [dev], ev).join()).toMatch(/注册归因/);
    expect(validateRiskVerdict("ACQUISITION_FRAUD", [acq, dev], ev)).toEqual([]);
    expect(validateRiskVerdict("ACQUISITION_NORMAL", [acq], ev).join()).toMatch(/刷量/);
  });

  it("批次大部分在报备的拉新计划里时不能判团伙换号（证据再多也要走拉新类结论）", () => {
    const ev = ids(facts(r3(), [{ planId: "P2", owner: "x" }]));
    const sus = ev.filter((e) => e.direction === "SUSPICIOUS" && e.type !== "ACQUISITION").map((e) => e.evidenceId);
    expect(validateRiskVerdict("GANG_REENTRY", sus, ev).join()).toMatch(/拉新计划/);
  });

  it("团伙换号必须引用指向团伙的关联证据；中奖率显著偏高时只能判配置漏洞", () => {
    const ev = ids(facts(r4()));
    const sus = ev.filter((e) => e.direction === "SUSPICIOUS").map((e) => e.evidenceId);
    const gang = validateRiskVerdict("GANG_REENTRY", sus, ev).join();
    expect(gang).toMatch(/团伙关联/);
    expect(gang).toMatch(/中奖率/);
  });

  it("配置漏洞必须有显著偏高的中奖率证据", () => {
    const ev = ids(facts(r4()));
    const win = ev.find((e) => e.type === "WIN_RATE")!.evidenceId;
    const dev = ev.find((e) => e.type === "DEVICE")!.evidenceId;
    expect(validateRiskVerdict("CONFIG_LOOPHOLE", [win], ev)).toEqual([]);
    expect(validateRiskVerdict("CONFIG_LOOPHOLE", [dev], ev).join()).toMatch(/中奖率/);
  });
});

describe("riskConfidence / riskUrgency", () => {
  it("置信度按引用里支持结论的独立证据类型数：≥4 high、3 medium、其余 low；查不实一律 low", () => {
    const ev = facts(r1());
    const sus = ev.filter((e) => e.direction === "SUSPICIOUS");
    expect(riskConfidence("GANG_REENTRY", sus)).toBe("high");
    expect(riskConfidence("GANG_REENTRY", sus.slice(0, 3))).toBe("medium");
    expect(riskConfidence("GANG_REENTRY", sus.slice(0, 2))).toBe("low");
    expect(riskConfidence("INCONCLUSIVE", sus)).toBe("low");
    const benign = facts(r2(), [{ planId: "P1", owner: "x" }]).filter((e) => e.direction === "BENIGN");
    expect(riskConfidence("ACQUISITION_NORMAL", benign)).toBe("high");
  });

  it("P0：高价值奖品按最近 10 分钟的速度 30 分钟内抽完，且这批拿走超过 10%；P1：触发了信号或要处置；P2：查不实 / 正常", () => {
    const stock = { total: 100, remaining: 40, wonLast10m: 20 };
    expect(riskUrgency({ verdict: "GANG_REENTRY", triggered: true, highValue: stock, batchHighValueWins: 12 }).urgency).toBe("P0");
    expect(riskUrgency({ verdict: "GANG_REENTRY", triggered: true, highValue: stock, batchHighValueWins: 5 }).urgency).toBe("P1");
    expect(riskUrgency({ verdict: "GANG_REENTRY", triggered: false, highValue: { total: 100, remaining: 90, wonLast10m: 2 }, batchHighValueWins: 12 }).urgency).toBe("P1");
    expect(riskUrgency({ verdict: "INCONCLUSIVE", triggered: true, highValue: stock, batchHighValueWins: 12 }).urgency).toBe("P2");
    expect(riskUrgency({ verdict: "ACQUISITION_NORMAL", triggered: true, highValue: null, batchHighValueWins: 0 }).urgency).toBe("P2");
  });
});
