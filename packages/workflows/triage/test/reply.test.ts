import { describe, expect, it } from "vitest";
import { memberReply } from "../src/reply.js";

// 给用户的答复只说结论，不带阶段、故障码、证据（design §工作流③：答复全部由代码按组结论生成）
describe("给用户的答复", () => {
  const INTERNAL = /售罄|库存|黑名单|风险|风控|名单|复核|内部口径|规则树|链路|S7|AWARD_TASK_STUCK|消息/;
  const answered = (expectedCode: string | null, conclusion: "NOT_FAULT" | "FIX_FIRST" = "NOT_FAULT") =>
    memberReply({ status: "ANSWERED", conclusion, expectedCode, result: null, grouped: false });

  it("还在排查：处理中；同类问题集中排查时说明", () => {
    expect(memberReply({ status: "PENDING", conclusion: null, expectedCode: null, result: null, grouped: false }).state).toBe("PROCESSING");
    expect(memberReply({ status: "GROUPED", conclusion: null, expectedCode: null, result: null, grouped: true }).reply).toContain("同类问题");
  });

  it("不是故障：告诉用户这次抽奖正常完成，不说内部环节", () => {
    const r = answered(null);
    expect(r.state).toBe("ANSWERED");
    expect(r.reply).toContain("正常");
    expect(r.reply).not.toMatch(INTERNAL);
  });

  it("售罄、黑名单、风险名单、没配模板的：和正常抽奖同一句答复", () => {
    for (const code of ["SOLD_OUT_FALLBACK", "BLACKLIST_TAKEOVER", "RISK_LIST_TAKEOVER", "SOMETHING_NEW"]) expect(answered(code).reply).toBe(answered(null).reply);
  });

  it("概率类质疑：说明每次按配置概率独立随机，不说内部环节", () => {
    const r = answered("PROBABILITY_NORMAL");
    expect(r.state).toBe("ANSWERED");
    expect(r.reply).toContain("概率");
    expect(r.reply).not.toMatch(INTERNAL);
  });

  it("次数锁：告诉用户继续抽奖可以解锁；待发放：只说正在发放", () => {
    expect(answered("QUOTA_LOCK_FALLBACK").reply).toContain("解锁");
    expect(answered("AWARD_ON_HOLD").reply).toContain("发放中");
    expect(answered("AWARD_ON_HOLD").reply).not.toMatch(INTERNAL);
  });

  it("平台问题：核对通过等补发、补发完成、先修复，都不暴露阶段和故障码", () => {
    const verified = memberReply({ status: "CARDED", conclusion: "REISSUE", expectedCode: null, result: null, grouped: true }).reply;
    expect(verified).toContain("补发");
    expect(verified).not.toMatch(INTERNAL);
    const done = memberReply({ status: "REISSUED", conclusion: "REISSUE", expectedCode: null, result: "补发完成，回读核对：中奖记录已变为 completed", grouped: true }).reply;
    expect(done).toContain("已为你补发");
    // 命令网关的回读说明不给用户看
    expect(done).not.toMatch(/completed|回读|中奖记录/);
    expect(answered(null, "FIX_FIRST").reply).toContain("平台");
  });

  it("转人工、分歧用例、补发失败、被驳回：转人工客服，只说答复会出现在这里，不承诺会联系", () => {
    for (const status of ["MANUAL", "REISSUE_FAILED", "REJECTED"] as const) {
      const r = memberReply({ status, conclusion: "MANUAL", expectedCode: null, result: null, grouped: false });
      expect(r.state).toBe("MANUAL");
      expect(r.reply).toContain("人工客服");
      expect(r.reply).not.toContain("联系你");
    }
  });

  it("单独排查中：处理中；对不上抽奖记录：请用户在那一次抽奖上反馈", () => {
    expect(memberReply({ status: "SOLO", conclusion: null, expectedCode: null, result: null, grouped: true }).state).toBe("PROCESSING");
    const r = memberReply({ status: "NEED_DRAW", conclusion: null, expectedCode: null, result: null, grouped: true });
    expect(r.reply).toContain("对结果有疑问");
    expect(r.reply).not.toMatch(INTERNAL);
  });
});
