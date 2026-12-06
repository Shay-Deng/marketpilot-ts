import { describe, expect, it } from "vitest";
import { REPORT_FN } from "../src/schemas.js";

// 出报告的参数整理：没有根因的结论不需要 rootCause，模型填了空壳也不该让整份报告作废
describe("submit_report 参数整理", () => {
  const ev = [{ evidenceId: "ev_1", level: 1, summary: "S2 抽奖订单 1 条" }];
  const parse = (raw: unknown) => REPORT_FN.schema.safeParse(REPORT_FN.normalize ? REPORT_FN.normalize(raw) : raw);

  it("NO_ISSUE 带了空的 rootCause：去掉 rootCause 后通过", () => {
    const r = parse({ verdict: "NO_ISSUE", rootCause: { stage: "", code: "", summary: "" }, evidence: ev, unknowns: [] });
    expect(r.success).toBe(true);
    expect(r.data).not.toHaveProperty("rootCause");
  });

  it("INCONCLUSIVE 带了 rootCause：同样去掉", () => {
    const r = parse({ verdict: "INCONCLUSIVE", rootCause: { stage: "S5", code: "X", summary: "猜的" }, evidence: ev, unknowns: [] });
    expect(r.success).toBe(true);
    expect(r.data).not.toHaveProperty("rootCause");
  });

  it("ROOT_CAUSE_FOUND 的 rootCause 原样保留，填错照样拒绝", () => {
    const ok = parse({ verdict: "ROOT_CAUSE_FOUND", rootCause: { stage: "S7", code: "AWARD_TASK_STUCK", summary: "卡住" }, evidence: ev, unknowns: [] });
    expect(ok.success && ok.data.rootCause?.stage).toBe("S7");
    expect(parse({ verdict: "ROOT_CAUSE_FOUND", rootCause: { stage: "", code: "", summary: "" }, evidence: ev, unknowns: [] }).success).toBe(false);
  });

  it("不是对象时原样交给 schema 报错", () => {
    expect(parse("oops").success).toBe(false);
  });
});
