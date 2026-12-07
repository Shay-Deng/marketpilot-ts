import { describe, expect, it } from "vitest";
import { classifyFeedback, faqReply } from "../src/feedback.js";

// 反馈分类由代码按关键词定（design §知识检索：规则答疑）：带了抽奖记录或说结果不对的走 RCA，问规则的走答疑
describe("反馈分类", () => {
  it.each([
    ["大奖要抽几次才能抽中？", "RULES"],
    ["保底是怎么算的", "RULES"],
    ["活动什么时候截止", "RULES"],
    ["昨天抽中的奖品一直没到账", "RESULT"],
    ["积分被多扣了", "RESULT"],
    // 两类词都有时按结果不对处理：漏答规则只是体验差，漏查结果是资损
    ["规则说抽 10 次解锁，我抽了 12 次还是没发", "RESULT"],
    // 都没命中：默认走 RCA
    ["你好", "RESULT"],
  ])("%s → %s", (text, kind) => {
    expect(classifyFeedback(text, false)).toBe(kind);
  });

  it("带了抽奖记录一律走 RCA", () => {
    expect(classifyFeedback("这个奖品的规则是什么意思", true)).toBe("RESULT");
  });
});

describe("规则答疑的答复", () => {
  const cite = { chunkId: "kb_0123456789abcdef", anchor: "rule:100301:lock", title: "活动 100301 规则 第4条 奖品解锁", version: "v1" };
  const report = (mode: "MODEL" | "FALLBACK" | "NO_MATCH") => ({
    kind: "FAQ" as const,
    question: "大奖要抽几次",
    activityId: "100301",
    answer: "累计抽奖满 10 次后解锁。",
    citations: mode === "NO_MATCH" ? [] : [cite],
    mode,
    issues: [],
    retrieved: [],
    degraded: [],
  });

  it("还在查：处理中", () => {
    expect(faqReply({ status: "RUNNING", report: null }).state).toBe("PROCESSING");
  });

  it("答复带条款标题，去掉活动编号前缀", () => {
    const r = faqReply({ status: "DONE", report: report("MODEL") as never });
    expect(r).toEqual({ state: "ANSWERED", reply: "累计抽奖满 10 次后解锁。", citations: [{ title: "第4条 奖品解锁" }] });
  });

  it("没检索到条款或 run 失败：转人工，不编答案", () => {
    for (const r of [faqReply({ status: "DONE", report: report("NO_MATCH") as never }), faqReply({ status: "FAILED", report: null })]) {
      expect(r.state).toBe("ANSWERED");
      expect(r.reply).toContain("人工");
      expect(r.citations).toBeUndefined();
    }
  });
});
