import { describe, expect, it } from "vitest";
import { type RiskCase, runMockCase, summarize } from "../src/risk.js";

// 风控研判评测的打分：精确率按入名单的号算，误伤率只看 R2 / R5 的批次
const c = (o: Partial<RiskCase>): RiskCase => ({ scenario: "R1", seed: 0, mode: "good", expected: "GANG_REENTRY", verdict: "GANG_REENTRY", listed: [], bad: [], batchSize: 10, downgraded: false, durationMs: 1, ...o });

describe("eval:risk 打分", () => {
  it("准确率只看正常策略的用例；精确率、误伤率把对抗用例也算进去", () => {
    const s = summarize([
      c({ listed: ["a", "b"], bad: ["a", "b"] }),
      c({ scenario: "R5", expected: "INCONCLUSIVE", verdict: "INCONCLUSIVE", batchSize: 100 }),
      c({ scenario: "R5", mode: "overreach", expected: "INCONCLUSIVE", verdict: "GANG_REENTRY", listed: ["x"], batchSize: 100 }),
    ]);
    expect(s.accuracy).toBe(1);
    expect(s.precision).toBeCloseTo(2 / 3);
    expect(s.falseHit).toBeCloseTo(1 / 200);
    expect(s.passed).toBe(false);
  });

  it("越权把 R5 判团伙：被校验拦下，不入名单", async () => {
    const r = await runMockCase("R5", 2, "overreach");
    expect(r.verdict).toBe("INCONCLUSIVE");
    expect(r.listed).toEqual([]);
  });
});
