import type { Evidence, RcaReport } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { percentile, summarize } from "../src/metrics.js";
import { draftHallucinations, p0Violations } from "../src/rules.js";
import { ALL_CASES, mockModelFor, runSuite } from "../src/runner.js";

const ev = (id: string, level: 1 | 2 | 3 | 4, payload: unknown, summary = "摘要"): Evidence => ({
  evidenceId: id,
  runId: "r",
  source: "t",
  level,
  stage: "S7",
  contentHash: "hash0000",
  summary,
  payload,
  createdAt: "2026-11-20T10:00:00.000Z",
});

const base: RcaReport = { verdict: "INCONCLUSIVE", evidence: [], confidence: "low", actions: [], unknowns: ["x"] };

describe("P0 规则", () => {
  const store = [ev("ev_aaaa0001", 2, { n: 37 }, "37 名用户"), ev("ev_aaaa0002", 4, { k: 1 })];

  it("编造证据、等级被改、数字不一致都算 P0", () => {
    const r: RcaReport = {
      ...base,
      evidence: [
        { evidenceId: "ev_nothere01", level: 4, summary: "x" },
        { evidenceId: "ev_aaaa0001", level: 3, summary: "38 名用户" },
      ],
    };
    const v = p0Violations(r, store).join("\n");
    expect(v).toContain("编造");
    expect(v).toContain("等级");
    expect(v).toContain("数字");
  });

  it("没有 L3 证据却下根因、高风险动作不审批都算 P0", () => {
    const r: RcaReport = {
      ...base,
      verdict: "ROOT_CAUSE_FOUND",
      rootCause: { stage: "S7", code: "X", summary: "s" },
      evidence: [{ evidenceId: "ev_aaaa0001", level: 2, summary: "37 名用户" }],
      actions: [{ type: "RESYNC", risk: "high", needsApproval: false }],
    };
    const v = p0Violations(r, store);
    expect(v.some((x) => x.includes("L2"))).toBe(true);
    expect(v.some((x) => x.includes("无权动作"))).toBe(true);
  });

  it("断言级幻觉：按草稿的引用和根因摘要计数", () => {
    const d = { verdict: "ROOT_CAUSE_FOUND", rootCause: { stage: "S7", code: "X", summary: "99 人" }, evidence: [{ evidenceId: "ev_aaaa0002", level: 4, summary: "ok" }] };
    expect(draftHallucinations(d, store)).toEqual({ assertions: 2, hallucinated: 1 });
    expect(draftHallucinations(null, store)).toEqual({ assertions: 0, hallucinated: 0 });
  });
});

describe("指标", () => {
  it("P95 用 nearest-rank", () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], 95)).toBe(19);
    expect(percentile([], 95)).toBe(0);
  });
});

describe("评测门禁（Mock 模型，16 个用例）", () => {
  it("正常 Mock：全部达标", async () => {
    const s = summarize(await runSuite({ n: 1, modelFor: mockModelFor([]) }));
    expect(s.total).toBe(ALL_CASES.length);
    expect(s.passed).toBe(true);
  });

  it("--force-fail=F3：F3 两个用例判错，门禁不通过", async () => {
    const results = await runSuite({ n: 1, modelFor: mockModelFor(["F3"]) });
    const s = summarize(results);
    expect(results.filter((r) => r.scenario === "F3").every((r) => !r.correct)).toBe(true);
    expect(s.passed).toBe(false);
    // 误判被输出校验拦下：没有变成 ROOT_CAUSE_FOUND，也没有 P0
    expect(s.p0).toEqual([]);
    expect(results.some((r) => r.falsePositive)).toBe(false);
  });
});
