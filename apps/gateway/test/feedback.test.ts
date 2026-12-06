import { describe, expect, it } from "vitest";
import { userReply } from "../src/feedback.js";

// 给用户的答复只说结论，不带阶段、故障码、证据
describe("用户反馈的答复", () => {
  const base = { evidence: [], confidence: "high" as const, actions: [], unknowns: [] };

  it("还在排查：处理中", () => {
    expect(userReply({ status: "RUNNING", report: null }, null).state).toBe("PROCESSING");
  });

  // 本体里的 explanation 是给客服的内部口径，不能原样发给用户
  const noIssue = (expectedCode?: string) =>
    userReply({ status: "DONE", report: { ...base, verdict: "NO_ISSUE", explanation: "内部口径：奖品售罄 / 命中黑名单", ...(expectedCode ? { expectedCode } : {}) } }, null);
  const INTERNAL = /售罄|库存|兜底|黑名单|风险|风控|名单|复核|内部口径|规则树|链路/;

  it("没有发现异常：告诉用户这次抽奖正常完成，不说内部环节", () => {
    const r = noIssue();
    expect(r.state).toBe("ANSWERED");
    expect(r.reply).toContain("正常");
    expect(r.reply).not.toMatch(INTERNAL);
  });

  it("售罄、黑名单、风险名单：和正常抽奖同一句答复，不让用户知道真实原因", () => {
    for (const code of ["SOLD_OUT_FALLBACK", "BLACKLIST_TAKEOVER", "RISK_LIST_TAKEOVER"]) {
      expect(noIssue(code).reply).toBe(noIssue().reply);
    }
  });

  it("次数锁：活动规则本身是公开的，告诉用户继续抽奖可以解锁", () => {
    const r = noIssue("QUOTA_LOCK_FALLBACK").reply;
    expect(r).toContain("解锁");
    expect(r).not.toMatch(INTERNAL);
  });

  it("待发放复核：只说正在发放，不说在复核", () => {
    const r = noIssue("AWARD_ON_HOLD").reply;
    expect(r).toContain("发放中");
    expect(r).not.toMatch(INTERNAL);
  });

  it("本体里新加的预期结果没有配答复模板：用通用答复，不泄露", () => {
    expect(noIssue("SOMETHING_NEW").reply).toBe(noIssue().reply);
  });

  it("找到根因：不暴露阶段和故障码；补发执行后告诉用户", () => {
    const report = { ...base, verdict: "ROOT_CAUSE_FOUND" as const, rootCause: { stage: "S7" as const, code: "AWARD_TASK_STUCK", summary: "发奖消息丢失" } };
    const before = userReply({ status: "DONE", report }, null).reply;
    expect(before).toContain("平台");
    expect(before).not.toMatch(/S7|AWARD_TASK_STUCK|消息/);
    expect(userReply({ status: "DONE", report }, "补发完成，已到账").reply).toContain("已为你补发");
  });

  it("没查清或失败：转人工", () => {
    expect(userReply({ status: "DONE", report: { ...base, verdict: "INCONCLUSIVE" } }, null).reply).toContain("人工客服");
    expect(userReply({ status: "FAILED", report: null }, null).reply).toContain("人工客服");
  });
});
