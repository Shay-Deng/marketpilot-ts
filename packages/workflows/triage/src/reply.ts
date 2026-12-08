import type { GroupConclusion, MemberStatus } from "@marketpilot/contracts";

// 给用户的答复（design §工作流③）：只说结论和接下来会怎样，不暴露阶段、故障码、证据、预期结果的真实原因
//   答复全部由代码按组结论生成，不让模型直接对用户说话

// MANUAL：已转人工、还没有人工答复（design §无断点的工单与人工队列）；人工答复后变成 ANSWERED
export type ReplyState = "PROCESSING" | "ANSWERED" | "MANUAL";

export const NORMAL_REPLY = "已核对你这次抽奖的全过程，抽奖和发奖都正常完成，奖品已发到你的账户。抽奖结果由系统按活动概率随机产生，请放心。";

// 预期结果码 → 答复。售罄、黑名单、风险名单这类原因告诉用户只会让体验变差，风险名单还会提醒作弊的人"被发现了"，
//   所以和正常抽奖用同一句；只有用户自己能做点什么的（次数锁：继续抽就能解锁）才多说一句。没配模板的一律用通用答复
export const EXPECTED_REPLIES: Record<string, string> = {
  QUOTA_LOCK_FALLBACK:
    "已核对你这次抽奖的全过程，没有异常。部分奖品需要累计抽奖达到一定次数后才会解锁，你这次抽奖时还没解锁，所以发放的是保底奖励，已经到账。继续抽奖就有机会解锁。",
  AWARD_ON_HOLD: "你抽中的奖品正在发放中，核对完成后会自动到账，请稍后留意账户。",
  // 概率类质疑（design §工作流③ 概率类投诉）：代码核对过链路、没有断点
  PROBABILITY_NORMAL:
    "已核对你的抽奖记录，抽奖和发奖都正常完成。每次抽奖都按活动配置的概率独立随机产生，连续没抽中大奖属于正常波动，请放心。",
};

// 系统里没有联系用户的渠道：只说答复会出现在哪里，不承诺"会联系你"
export const MANUAL_REPLY = "这次没能自动核实清楚，已转人工客服核对，答复会显示在这里。";

export const NEED_DRAW_REPLY = "没有找到你在这段时间的抽奖记录。请在抽奖记录里找到有疑问的那一次，点「对结果有疑问？」提交，我们会按那一次的记录核对。";

export function memberReply(i: { status: MemberStatus; conclusion: GroupConclusion | null; expectedCode: string | null; result: string | null; grouped: boolean }): { state: ReplyState; reply: string } {
  switch (i.status) {
    case "SOLO":
      return { state: "PROCESSING", reply: "已收到你的反馈，正在单独核对这次抽奖的全过程，一般一分钟内给你答复。" };
    case "NEED_DRAW":
      return { state: "ANSWERED", reply: NEED_DRAW_REPLY };
    case "PENDING":
    case "GROUPED":
    case "VERIFY":
      return {
        state: "PROCESSING",
        reply: i.grouped ? "已收到你的反馈，同类问题正在集中排查，核对完会给你答复。" : "已收到你的反馈，正在核对这次抽奖的全过程，一般一分钟内给你答复。",
      };
    case "VERIFIED":
    case "CARDED":
      return { state: "ANSWERED", reply: "核实是平台这边的问题，不是你操作的原因。已经为你安排补发，审批通过后会自动到账，请留意账户。" };
    case "REISSUED":
      // 命令网关的回读说明（"中奖记录已变为 completed"）是内部口径，只给员工看
      return { state: "ANSWERED", reply: "核实是平台的问题，给你带来不便很抱歉。已为你补发，请到账户里查收。" };
    case "ANSWERED":
      if (i.conclusion === "FIX_FIRST") return { state: "ANSWERED", reply: "核实是平台这边的问题，不是你操作的原因。已经转给技术同学处理，处理完成后会为你补发或补偿，请留意账户变化。" };
      return { state: "ANSWERED", reply: (i.expectedCode && EXPECTED_REPLIES[i.expectedCode]) || NORMAL_REPLY };
    default:
      return { state: "MANUAL", reply: MANUAL_REPLY };
  }
}
