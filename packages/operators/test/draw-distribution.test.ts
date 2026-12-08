import { describe, expect, it } from "vitest";
import { chiSquarePValue, DEFAULT_DRAW_DISTRIBUTION, testDrawDistribution } from "../src/index.js";

// 出奖分布检验（design §工作流③ 概率类投诉）：
//   只统计责任链走默认抽奖、规则树接管前按概率抽中的奖品；和配置概率做卡方拟合优度检验
//   样本 < 300 或有效格子 < 2：样本不足；p < 0.001 或配置概率为 0 的奖品被抽中：偏离

describe("chiSquarePValue", () => {
  // 卡方分布上分位点的查表值
  it.each([
    [3.841, 1, 0.05],
    [5.991, 2, 0.05],
    [6.635, 1, 0.01],
    [29.588, 10, 0.001],
    [18.307, 10, 0.05],
  ])("χ²=%f、自由度 %i 时 p ≈ %f", (x, df, p) => {
    expect(chiSquarePValue(x, df)).toBeCloseTo(p, 3);
  });

  it("χ²=0 时 p=1", () => {
    expect(chiSquarePValue(0, 4)).toBe(1);
  });

  it("χ² 很大时 p 趋近 0，不出 NaN", () => {
    const p = chiSquarePValue(5000, 3);
    expect(p).toBeGreaterThanOrEqual(0);
    expect(p).toBeLessThan(1e-10);
  });
});

const cells = (drawn: number[], rates = [0.6, 0.3, 0.09, 0.01]) => drawn.map((d, i) => ({ awardId: `a${i + 1}`, configuredRate: rates[i] ?? 0, drawn: d }));

describe("testDrawDistribution", () => {
  it("实际出奖和配置一致：不偏离", () => {
    const r = testDrawDistribution(cells([603, 296, 91, 10]));
    expect(r.verdict).toBe("NORMAL");
    expect(r.sampled).toBe(1000);
    expect(r.pValue).toBeGreaterThan(0.05);
  });

  it("一等奖出得明显少：偏离，并指出偏离最大的奖品", () => {
    // 配置 30%，实际只出了 15%
    const r = testDrawDistribution(cells([750, 150, 90, 10]));
    expect(r.verdict).toBe("DEVIATED");
    expect(r.pValue).toBeLessThan(0.001);
    expect(r.worst?.awardId).toBe("a2");
    expect(r.worst?.configuredRate).toBeCloseTo(0.3);
    expect(r.worst?.actualRate).toBeCloseTo(0.15);
    expect(r.reason).toContain("a2");
  });

  it("样本少于 300：样本不足，不下结论", () => {
    const r = testDrawDistribution(cells([100, 20, 5, 0]));
    expect(r.verdict).toBe("INSUFFICIENT");
    expect(r.reason).toContain("300");
  });

  it("配置概率为 0 的奖品被抽中：直接判偏离", () => {
    const r = testDrawDistribution(cells([500, 400, 99, 1], [0.6, 0.4, 0, 0]));
    expect(r.verdict).toBe("DEVIATED");
    expect(r.reason).toContain("配置概率为 0");
  });

  it("期望值 < 5 的格子合并后再算：稀有奖品抽中 1 次不单独判偏离", () => {
    // a4 配置 0.1%，期望 1 次，实际 3 次；单独算会贡献很大的 χ²
    const r = testDrawDistribution(cells([600, 300, 97, 3], [0.6, 0.3, 0.099, 0.001]));
    expect(r.verdict).toBe("NORMAL");
  });

  it("合并后不足 2 格：样本不足", () => {
    const r = testDrawDistribution(cells([999, 1], [0.999, 0.001]), { ...DEFAULT_DRAW_DISTRIBUTION, minSample: 300 });
    expect(r.verdict).toBe("INSUFFICIENT");
  });

  it("配置概率之和不是 1：按比例归一", () => {
    // 底座按概率之和成比例装配查找表
    const r = testDrawDistribution(cells([600, 300, 100], [6, 3, 1]));
    expect(r.verdict).toBe("NORMAL");
  });
});
