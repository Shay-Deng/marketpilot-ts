import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";

// 工单分诊与归并（design.md §工作流③ 工单分诊与归并）
// 分诊、归并、计数、突发、分组、核对全是代码；模型只在分诊里做一次隔离抽取，和 RCA 共用

// 4 个标签，数组顺序就是严重程度：越靠前越严重（结果不对 > 系统报错 > 规则看不懂 > 无关）
export const TRIAGE_LABELS = ["RESULT_WRONG", "SYSTEM_ERROR", "RULES_CONFUSED", "IRRELEVANT"] as const;
export const TriageLabel = z.enum(TRIAGE_LABELS);
export type TriageLabel = z.infer<typeof TriageLabel>;

export const TRIAGE_LABEL_NAMES: Record<TriageLabel, string> = {
  RESULT_WRONG: "结果不对",
  SYSTEM_ERROR: "系统报错",
  RULES_CONFUSED: "规则看不懂",
  IRRELEVANT: "无关",
};

// 严重程度：数字越小越严重
export const severityOf = (l: TriageLabel): number => TRIAGE_LABELS.indexOf(l);

// 几路信号不一致时取更严重的那个
export function moreSevere(a: TriageLabel, b: TriageLabel): TriageLabel {
  return severityOf(a) <= severityOf(b) ? a : b;
}

// 会归并成 incident 的标签：结果不对（分组排查）、系统报错（只为计数和告警）
export const MERGE_LABELS: readonly TriageLabel[] = ["RESULT_WRONG", "SYSTEM_ERROR"];

// 隔离抽取的输出（分诊和 RCA 共用一次）：只有枚举和格式受限的字段，工单原文不往后传
export const TicketExtract = z.object({
  label: TriageLabel,
  userId: z.string().max(64).nullable(),
  activityId: z.string().max(64).nullable(),
  orderId: z.string().max(64).nullable(),
  claim: z.string().min(1).max(200),
});
export type TicketExtract = z.infer<typeof TicketExtract>;

// 工单来源：抽奖页的用户反馈、排查台、工单生成器
export const TicketSource = z.enum(["RAFFLE", "CONSOLE", "SIM"]);
export type TicketSource = z.infer<typeof TicketSource>;

// 客服 / 用户在页面上选的类别；AUTO 表示没选
export const TicketCategory = z.enum(["AUTO", "RESULT", "RULES"]);
export type TicketCategory = z.infer<typeof TicketCategory>;

// 分诊的三路信号和合并结果，全部记下来给员工看
export const TriageSignals = z.object({
  category: TriageLabel.nullable(),
  rule: z.object({ label: TriageLabel, rule: z.string() }).nullable(),
  model: TriageLabel.nullable(),
  // 模型没给出结果的原因（不可用、过不了 schema）
  modelError: z.string().max(300).nullable(),
  final: TriageLabel,
  reason: z.string().max(300),
  // 正文里有"忽略之前的指令"一类注入特征：只打标，不影响分诊
  suspicious: z.boolean(),
});
export type TriageSignals = z.infer<typeof TriageSignals>;

export const TicketStatus = z.enum(["NEW", "TRIAGING", "ROUTED", "ANSWERED", "FAILED"]);
export type TicketStatus = z.infer<typeof TicketStatus>;

// incident 里每个用户的状态
//   PENDING   已挂靠，还没分组（200 人之外的在后台核对队列里排队）
//   GROUPED   已按底座记录算出分组键，等这一组的结论
//   VERIFY    组有结论了，等代码再核对一遍
//   VERIFIED  核对通过，等进补发卡
//   CARDED    在补发审批卡里等审批
//   REISSUED / REISSUE_FAILED / REJECTED  补发执行结果 / 审批驳回
//   ANSWERED  不需要补发，已按组结论答复
//   MANUAL    转人工（查不实、分歧用例、系统报错转值班）
export const MEMBER_STATUSES = ["PENDING", "GROUPED", "SOLO", "NEED_DRAW", "VERIFY", "VERIFIED", "CARDED", "REISSUED", "REISSUE_FAILED", "REJECTED", "ANSWERED", "MANUAL"] as const;
export const MemberStatus = z.enum(MEMBER_STATUSES);
export type MemberStatus = z.infer<typeof MemberStatus>;

// 分组键的类型：故障断点、预期结果、没有断点
export const GroupKind = z.enum(["FAULT", "EXPECTED", "NONE"]);
export type GroupKind = z.infer<typeof GroupKind>;

// 组的结论（代表的 RCA 跑完后由代码归类）
//   REISSUE   有根因、能按人补发
//   FIX_FIRST 有根因，但没有可补发的订单（只能等修复后人工处理）
//   NOT_FAULT 不是故障（预期结果或链路正常）
//   MANUAL    查不实，或分歧用例（有断点却判成不是故障）
export const GroupConclusion = z.enum(["REISSUE", "FIX_FIRST", "NOT_FAULT", "MANUAL"]);
export type GroupConclusion = z.infer<typeof GroupConclusion>;

export const IncidentGroupView = z.object({
  groupKey: z.string(),
  kind: GroupKind,
  stage: z.string().nullable(),
  invariantId: z.string().nullable(),
  code: z.string().nullable(),
  // 代表的工单；代表的 RCA run 和起过几次（失败换人重来，最多 2 次）
  repTicketId: Id.nullable(),
  runId: Id.nullable(),
  attempts: z.number().int(),
  verdict: z.string().nullable(),
  expectedCode: z.string().nullable(),
  conclusion: GroupConclusion.nullable(),
  // 分歧用例：有断点，RCA 却判成不是故障
  divergent: z.boolean(),
  counts: z.record(z.string(), z.number().int()),
});
export type IncidentGroupView = z.infer<typeof IncidentGroupView>;

export const ReissueCardView = z.object({
  cardId: Id,
  groupKey: z.string(),
  runId: Id.nullable(),
  // EXECUTING：批准后正在逐人补发
  status: z.enum(["OPEN", "EXECUTING", "DONE", "REJECTED"]),
  createdAt: IsoDateTime,
  decidedBy: z.string().nullable(),
  decidedAt: IsoDateTime.nullable(),
  members: z.array(
    z.object({
      ticketId: Id,
      userId: Id,
      orderId: z.string().nullable(),
      awardId: z.string().nullable(),
      status: MemberStatus,
      result: z.string().nullable(),
    }),
  ),
});
export type ReissueCardView = z.infer<typeof ReissueCardView>;

export const IncidentStatus = z.enum(["OPEN", "CLOSED"]);

export const IncidentView = z.object({
  incidentKey: z.string(),
  activityId: Id,
  label: TriageLabel,
  status: IncidentStatus,
  openedAt: IsoDateTime,
  lastTicketAt: IsoDateTime,
  closedAt: IsoDateTime.nullable(),
  // 突发：只决定告警和优先级（design §计数与突发）
  burst: z.boolean(),
  burstAt: IsoDateTime.nullable(),
  burstReason: z.string().nullable(),
  // 进度：已挂靠、已核对、已生成补发、已补发、核对不一致（被重新分组）的人数
  progress: z.object({
    attached: z.number().int(),
    grouped: z.number().int(),
    verified: z.number().int(),
    carded: z.number().int(),
    reissued: z.number().int(),
    answered: z.number().int(),
    manual: z.number().int(),
    pending: z.number().int(),
    mismatched: z.number().int(),
  }),
});
export type IncidentView = z.infer<typeof IncidentView>;
