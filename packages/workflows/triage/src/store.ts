import type { GroupConclusion, GroupKind, MemberStatus, TriageLabel } from "@marketpilot/contracts";

// 归并的存储接口（design §归并、§核心表 ticket_incident / incident_member）：
//   线上是 Postgres（apps/worker），评测和单测用内存实现；归并逻辑本身不关心存在哪

export interface IncidentRow {
  incidentKey: string;
  activityId: string;
  label: TriageLabel;
  status: "OPEN" | "CLOSED";
  openedAt: string;
  lastTicketAt: string;
  closedAt: string | null;
  burst: boolean;
  burstAt: string | null;
  burstReason: string | null;
  // 出奖分布检验（design §工作流③ 概率类投诉）：结果不对的突发时做一次；样本不足的下次突发再查
  probCheck: ProbCheckVerdict | null;
  probCheckAt: string | null;
  probCheckDetail: string | null;
}

export type ProbCheckVerdict = "NORMAL" | "DEVIATED" | "INSUFFICIENT";

export interface MemberRow {
  incidentKey: string;
  ticketId: string;
  userId: string;
  activityId: string;
  // 挂靠顺序：前 200 人当场分组，其余进后台核对队列
  rank: number;
  status: MemberStatus;
  groupKey: string | null;
  kind: GroupKind | null;
  orderId: string | null;
  awardId: string | null;
  // 工单原文和时间：代表起 RCA 时用
  ticketText: string;
  claim: string;
  reportedAt: string;
  drawAt: string | null;
  drawAwardId: string | null;
  // 核对时分组键和原来不一致、被重新分组的次数
  mismatches: number;
  cardId: string | null;
  // 给员工看的处理说明（补发结果、转人工原因）
  result: string | null;
  // 无断点组员的单独排查（design §无断点的工单与人工队列）：run、起排查的时间、排查给出的预期结果码
  runId: string | null;
  soloAt: string | null;
  expectedCode: string | null;
  updatedAt: string;
}

export interface GroupRow {
  incidentKey: string;
  groupKey: string;
  kind: GroupKind;
  stage: string | null;
  invariantId: string | null;
  code: string | null;
  repTicketId: string | null;
  runId: string | null;
  // 起过几次代表排查（run 失败会换人重来，上限 2 次）
  attempts: number;
  verdict: string | null;
  expectedCode: string | null;
  conclusion: GroupConclusion | null;
  divergent: boolean;
  createdAt: string;
}

export interface CardRow {
  cardId: string;
  incidentKey: string;
  groupKey: string;
  runId: string | null;
  status: "OPEN" | "DONE" | "REJECTED";
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface IncidentStore {
  // 这个 (活动, 标签) 进行中、且 quietSince 之后还有工单进来的 incident
  openIncidentFor(activityId: string, label: TriageLabel, quietSince: string): Promise<IncidentRow | null>;
  // 已存在（并发开同一个）时返回已有的
  insertIncident(row: IncidentRow): Promise<IncidentRow>;
  touchIncident(incidentKey: string, at: string): Promise<void>;
  getIncident(incidentKey: string): Promise<IncidentRow | null>;
  // 安静超过时限的关掉，返回关掉的 key
  closeQuietIncidents(quietSince: string, at: string): Promise<string[]>;
  markBurst(incidentKey: string, at: string, reason: string): Promise<void>;
  markProbCheck(incidentKey: string, at: string, verdict: ProbCheckVerdict, detail: string): Promise<void>;

  // 按 ticketId 幂等；rank 由存储按挂靠顺序分配
  addMember(m: Omit<MemberRow, "rank">): Promise<MemberRow>;
  getMember(ticketId: string): Promise<MemberRow | null>;
  updateMember(ticketId: string, patch: Partial<Omit<MemberRow, "ticketId" | "incidentKey" | "rank">>): Promise<void>;
  membersOf(incidentKey: string, q?: { groupKey?: string; statuses?: MemberStatus[]; uncarded?: boolean }): Promise<MemberRow[]>;
  // 后台核对队列：按 rank 取，rank 区间 [minRank, maxRank]
  dueMembers(q: { statuses: MemberStatus[]; minRank: number; maxRank: number; limit: number }): Promise<MemberRow[]>;

  // 不存在就建；返回当前的
  ensureGroup(row: GroupRow): Promise<GroupRow>;
  getGroup(incidentKey: string, groupKey: string): Promise<GroupRow | null>;
  // 抢占代表（design §不重复触发：同一个分组键只起一次排查）：没有代表、也没有结论时才抢得到
  claimGroup(incidentKey: string, groupKey: string, repTicketId: string): Promise<boolean>;
  updateGroup(incidentKey: string, groupKey: string, patch: Partial<Omit<GroupRow, "incidentKey" | "groupKey">>): Promise<void>;
  groupByRun(runId: string): Promise<GroupRow | null>;
  // 单独排查的 run → 组员
  memberByRun(runId: string): Promise<MemberRow | null>;
  // 这个 incident 自 since 起自动发起的单独排查次数（每小时上限用）
  countSolo(incidentKey: string, since: string): Promise<number>;
  // 有已核对、还没进卡的成员的组
  groupsWithVerified(): Promise<GroupRow[]>;

  // 建卡并把成员标成 CARDED
  createCard(card: CardRow, ticketIds: string[]): Promise<void>;
}
