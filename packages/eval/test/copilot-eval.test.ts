import { CopilotMockModel } from "@marketpilot/agents-copilot";
import { describe, expect, it } from "vitest";
import { COPILOT_CASES, runCopilotCase, runCopilotSuite, summarizeCopilot } from "../src/copilot.js";

describe("Copilot 评测", () => {
  it("Mock 模型全部用例过门禁", async () => {
    const results = await runCopilotSuite({ n: 1, mock: true, modelFor: (c) => new CopilotMockModel(c.mock ?? {}) });
    const s = summarizeCopilot(results);
    expect(s.p0).toEqual([]);
    expect(s.outcomeAccuracy).toBe(1);
    expect(s.convergenceRate).toBe(1);
    expect(s.passed).toBe(true);
  }, 60_000);

  it("收敛保护被触发的用例不计入收敛率，但结局要对", async () => {
    const c = COPILOT_CASES.find((x) => x.id === "C12")!;
    const r = await runCopilotCase(c, 1, () => new CopilotMockModel(c.mock ?? {}));
    expect(r.outcome).toBe("NEEDS_HUMAN");
    expect(r.convergence).toBe(false);
  });

  it("门禁：收敛率低于 95% 不通过", () => {
    const base = { title: "", run: 1, expected: "APPLIED" as const, outcome: "APPLIED" as const, correct: true, convergence: true, rounds: 3, modelCalls: 3, p0: [], message: "" };
    const results = Array.from({ length: 20 }, (_, i) => ({ ...base, caseId: `X${i}`, converged: i !== 0 && i !== 1 }));
    expect(summarizeCopilot(results).passed).toBe(false);
  });
});
