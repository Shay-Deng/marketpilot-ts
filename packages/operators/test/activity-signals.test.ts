import { describe, expect, it } from "vitest";
import {
  binomialUpperTail,
  bucketStart,
  evaluateActivitySignals,
  isRiskAccount,
  logGamma,
  riskEntryOf,
  type AwardWindowStats,
  windowPlan,
} from "../src/index.js";

// 实时指标流水线的纯函数（design.md §研判与处置 3. 活动维度信号、§实时行为流水线；plan-phase2.md M13）

describe("风险账号判定", () => {
  it("等级 ≥ 中高，且不是只有网络类标签", () => {
    expect(isRiskAccount("HIGH", ["GANG.MEMBER"])).toBe(true);
    expect(isRiskAccount("MEDIUM_HIGH", ["ACCOUNT.SMS_PLATFORM", "NETWORK.PROXY"])).toBe(true);
    expect(isRiskAccount("MEDIUM_HIGH", ["NETWORK.PROXY", "NETWORK.DIAL_UP"])).toBe(false);
    expect(isRiskAccount("MEDIUM", ["GANG.MEMBER"])).toBe(false);
    // 没有任何标签就说不清原因，不算
    expect(isRiskAccount("HIGH", [])).toBe(false);
  });

  it("变更 → 本地名单条目：只收营销 / 全部场景的账号、ACTIVE、未过期、是风险账号", () => {
    const now = Date.parse("2026-12-07T10:00:00Z");
    const base = {
      seq: 1,
      subjectType: "ACCOUNT",
      subjectValue: "u1",
      scene: "MARKETING",
      op: "UPSERT",
      riskLevel: "HIGH",
      riskLabels: ["GANG.MEMBER", "DEVICE.GROUP_CONTROL"],
      gangId: "G1",
      status: "ACTIVE",
      expireAt: "2026-12-08T00:00:00Z",
      version: 3,
    } as const;
    expect(riskEntryOf(base, now)).toEqual({ level: "HIGH", labels: ["GANG.MEMBER", "DEVICE.GROUP_CONTROL"], gangId: "G1", version: 3, expireAtMs: Date.parse("2026-12-08T00:00:00Z") });
    expect(riskEntryOf({ ...base, scene: "ALL" }, now)).not.toBeNull();
    expect(riskEntryOf({ ...base, expireAt: null }, now)?.expireAtMs).toBe(Number.POSITIVE_INFINITY);
    // 下面这些都要从名单里移除
    expect(riskEntryOf({ ...base, scene: "LOGIN" }, now)).toBeNull();
    expect(riskEntryOf({ ...base, subjectType: "DEVICE" }, now)).toBeNull();
    expect(riskEntryOf({ ...base, op: "REVOKE", status: "REVOKED" }, now)).toBeNull();
    expect(riskEntryOf({ ...base, op: "EXPIRE", status: "EXPIRED" }, now)).toBeNull();
    expect(riskEntryOf({ ...base, expireAt: "2026-12-07T09:59:59Z" }, now)).toBeNull();
    expect(riskEntryOf({ ...base, riskLevel: "MEDIUM_HIGH", riskLabels: ["NETWORK.PROXY"] }, now)).toBeNull();
  });
});

describe("窗口", () => {
  const start = Date.parse("2026-12-07T00:00:00Z");

  it("桶按事件时间对齐到 10 秒", () => {
    expect(bucketStart(start + 12_345, 10_000)).toBe(start + 10_000);
    expect(bucketStart(start + 9_999, 10_000)).toBe(start);
  });

  it("开场 10 分钟内用 10 秒窗口，之后用 1 分钟窗口；窗口结束后等 3 秒再算", () => {
    // 开场 25 秒：减掉 3 秒宽限是 22 秒，最近一个完整的 10 秒窗口是 [10, 20)
    expect(windowPlan(start, start + 25_000)).toEqual({ from: start + 10_000, to: start + 20_000, sizeMs: 10_000 });
    // 开场 22.5 秒：宽限后 19.5 秒，最近完整窗口是 [0, 10)
    expect(windowPlan(start, start + 22_500)).toEqual({ from: start, to: start + 10_000, sizeMs: 10_000 });
    // 开场 20 分钟：1 分钟窗口
    expect(windowPlan(start, start + 20 * 60_000 + 5_000)).toEqual({ from: start + 19 * 60_000, to: start + 20 * 60_000, sizeMs: 60_000 });
    // 还没有完整窗口
    expect(windowPlan(start, start + 5_000)).toBeNull();
  });
});

describe("二项检验", () => {
  it("logGamma 与阶乘一致", () => {
    expect(Math.exp(logGamma(6))).toBeCloseTo(120, 6);
    expect(Math.exp(logGamma(11))).toBeCloseTo(3_628_800, 2);
    expect(logGamma(1)).toBeCloseTo(0, 10);
  });

  it("上尾概率 P(X ≥ k) 与精确值一致", () => {
    // Binom(10, 0.5)：P(X ≥ 8) = (45 + 10 + 1) / 1024
    expect(binomialUpperTail(10, 8, 0.5)).toBeCloseTo(56 / 1024, 12);
    expect(binomialUpperTail(10, 10, 0.5)).toBeCloseTo(1 / 1024, 12);
    expect(binomialUpperTail(10, 0, 0.3)).toBe(1);
    expect(binomialUpperTail(10, 11, 0.3)).toBe(0);
    // Binom(20, 0.1)：P(X ≥ 5) ≈ 0.04317
    expect(binomialUpperTail(20, 5, 0.1)).toBeCloseTo(0.043174, 5);
  });

  it("大样本也稳定，不下溢成 NaN", () => {
    const p = binomialUpperTail(50_000, 2_000, 0.03);
    expect(p).toBeGreaterThanOrEqual(0);
    expect(p).toBeLessThan(1e-10);
    expect(binomialUpperTail(50_000, 1_480, 0.03)).toBeGreaterThan(0.5);
  });
});

describe("三个活动信号", () => {
  const HIGH = new Set([104, 105]);
  // 一个窗口内各档位的计数：draws 开出次数，riskDraws 其中风险账号抽中的次数
  const window = (rows: Array<[number, number, number]>): AwardWindowStats[] => rows.map(([awardId, draws, riskDraws]) => ({ awardId, draws, riskDraws, costFen: 0 }));

  it("① 风险账号抽奖占比 > 15% 告警；样本太少不判", () => {
    const s = evaluateActivitySignals({
      window: window([
        [101, 80, 20],
        [102, 20, 0],
      ]),
      highValueAwards: HIGH,
      stock: new Map(),
      cumulativeRiskWins: new Map(),
    });
    const share = s.find((x) => x.code === "RISK_DRAW_SHARE")!;
    expect(share.triggered).toBe(true);
    expect(share.value).toBeCloseTo(0.2, 10);
    expect(share.threshold).toBe(0.15);

    const few = evaluateActivitySignals({ window: window([[101, 10, 5]]), highValueAwards: HIGH, stock: new Map(), cumulativeRiskWins: new Map() });
    expect(few.find((x) => x.code === "RISK_DRAW_SHARE")!.triggered).toBe(false);
  });

  it("② 高价值奖品库存被风险账号拿走 > 10%（从开场累计），逐个奖品判", () => {
    const s = evaluateActivitySignals({
      window: window([[101, 100, 0]]),
      highValueAwards: HIGH,
      stock: new Map([
        [104, 50],
        [105, 100],
      ]),
      cumulativeRiskWins: new Map([
        [104, 6],
        [105, 10],
      ]),
    });
    const take = s.filter((x) => x.code === "RISK_STOCK_TAKE");
    expect(take.map((x) => [x.awardId, x.triggered])).toEqual([
      [104, true],
      [105, false],
    ]);
    expect(take[0]!.value).toBeCloseTo(0.12, 10);
  });

  it("③ 风险账号高价值中奖率 ≥ 全体 3 倍、期望中奖数 ≥ 5、二项检验 p < 0.01 才告警", () => {
    // 全体 1000 次，高价值 50 次（5%）；风险账号 200 次，高价值 40 次（20%，4 倍），期望 10 次
    const hit = evaluateActivitySignals({
      window: window([
        [101, 950, 160],
        [104, 50, 40],
      ]),
      highValueAwards: HIGH,
      stock: new Map(),
      cumulativeRiskWins: new Map(),
    }).find((x) => x.code === "RISK_HIGH_WIN_RATE")!;
    expect(hit.triggered).toBe(true);
    expect(hit.detail).toMatchObject({ riskDraws: 200, riskHighWins: 40, overallRate: 0.05, expectedWins: 10 });
    expect(hit.detail["pValue"] as number).toBeLessThan(0.01);

    // 倍数够但期望中奖数不到 5：不判
    const small = evaluateActivitySignals({
      window: window([
        [101, 990, 30],
        [104, 10, 3],
      ]),
      highValueAwards: HIGH,
      stock: new Map(),
      cumulativeRiskWins: new Map(),
    }).find((x) => x.code === "RISK_HIGH_WIN_RATE")!;
    expect(small.triggered).toBe(false);
    expect(small.detail["reason"]).toContain("期望中奖数");

    // 倍数不到 3 倍：不判
    const mild = evaluateActivitySignals({
      window: window([
        [101, 900, 180],
        [104, 100, 20],
      ]),
      highValueAwards: HIGH,
      stock: new Map(),
      cumulativeRiskWins: new Map(),
    }).find((x) => x.code === "RISK_HIGH_WIN_RATE")!;
    expect(mild.triggered).toBe(false);
  });

  it("没有风险账号、没有高价值奖品时信号都不触发，也不出 NaN", () => {
    const s = evaluateActivitySignals({ window: window([[101, 100, 0]]), highValueAwards: HIGH, stock: new Map(), cumulativeRiskWins: new Map() });
    expect(s.every((x) => !x.triggered && Number.isFinite(x.value))).toBe(true);
  });
});
