import type { CopilotInterrupt, CopilotResult, Evidence, RcaReport, RiskAction, RiskBrief, RiskTrigger, RunEvent } from "@marketpilot/contracts";

// gateway 客户端：开发时 Vite 把 /api 代理到 :3000，生产由 Caddy 转发

const BASE = "/api";

// 幂等键用的随机串。crypto.randomUUID 只在安全上下文（HTTPS 或 localhost）里有，本机用 http://*.sslip.io 访问时没有；
// getRandomValues 在普通 http 页面里也能用
function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...init?.headers },
    credentials: "same-origin",
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string };
  if (!res.ok) throw new ApiError(res.status, body.message ?? `请求失败（${res.status}）`);
  return body as T;
}

export interface Me {
  required: boolean;
  authenticated: boolean;
  model: string;
  // user：普通邀请码，只能用底座抽奖页；staff：客服 / 运营，能进排查台
  role?: "user" | "staff" | null;
  // 叠加真实底座时，底座自己的子站点
  showcase?: { raffle?: string; erp?: string; grafana?: string };
}

export interface Scenario {
  id: string;
  title: string;
}

export interface Injected {
  // 仿真底座才有数据集；真实底座的 run 不带数据集
  datasetId?: string;
  base?: "big-market";
  reportedAt?: string;
  notes?: Record<string, unknown> | null;
  scenario: string;
  title: string;
  distractor?: boolean;
  seed: number;
  targetUserId: string;
  activityId: string;
  ticketText: string;
  dataAsOf?: string;
  // 从底座抽奖页带过来的工单没有标准答案
  expected: { verdict: string; stage: string | null; code: string; keyEvidence: string[] } | null;
}

export interface BaseStatus {
  configured: boolean;
  scenarios?: (Scenario & { how?: string })[];
  health?: {
    baseMysql: boolean;
    ownMysql: boolean;
    redis: boolean;
    es: boolean;
    sendAwardConsumers: number;
    injectEnabled: boolean;
    decisionLog?: { enabled: boolean; indexed: number; lastIndexedAt: string; error: string };
  };
  error?: string;
}

// 命令网关的结果（Java agent-adapter）
export interface CommandResult {
  status: "ACCEPTED" | "DONE" | "ALREADY_DONE" | "REJECTED" | "FAILED";
  idempotencyKey?: string;
  message?: string;
  detail?: Record<string, unknown>;
  ticketId?: string;
}

export interface ApprovalRow {
  actionIndex: number;
  actionType: string;
  idempotencyKey: string;
  decision: "DRY_RUN" | "APPROVED" | "REJECTED";
  approver: string;
  ticketId: string | null;
  status: string | null;
  message: string | null;
  at: string;
}

export interface RaffleOrderPage {
  dataAsOf: string;
  syncedUpTo?: string | null;
  total: number;
  orders: Record<string, unknown>[];
}

export interface RaffleStats {
  activityId?: string;
  totalRaffleOrders?: number;
  byState?: Record<string, number>;
  histogram?: { at: string; count: number }[];
  activityOrders?: number;
  syncedUpTo?: string | null;
  dataAsOf?: string;
  [k: string]: unknown;
}

export interface RunSummary {
  runId: string;
  status: string;
  createdAt: string;
  ticket: string;
  verdict: string | null;
  datasetId: string | null;
  // feedback：底座抽奖页的用户反馈；console：排查台里的演练
  source?: "feedback" | "console";
}

export interface RunDetail {
  runId: string;
  status: string;
  report: RcaReport | null;
  datasetId: string | null;
  traceId: string | null;
}

// 排查台看的工单原文：用户原话、针对的抽奖、回给用户的答复
export interface TicketView {
  source: "feedback" | "console";
  createdAt: string;
  userId: string | null;
  activityId: string | null;
  content: string;
  drawAt: string | null;
  drawAwardId?: string | null;
  reportedAt: string | null;
  kind?: "RESULT" | "RULES";
  userReply: { state: "PROCESSING" | "ANSWERED"; reply: string; citations?: { title: string }[] } | null;
}

// 知识库（plan-phase2.md M14）
export interface KbStatus {
  enabled: boolean;
  mode?: "real" | "mock";
  embedModel?: string | null;
  sources?: Record<string, { chunks: number; docs: number; updatedAt: string | null }>;
  retiredChunks?: number;
}

export interface KbHit {
  chunkId: string;
  source: string;
  anchor: string;
  title: string;
  content: string;
  version: string;
  validFrom: string;
  ranks: { exact: number | null; keyword: number | null; vector: number | null };
  score: number;
}

export interface KbResult {
  dataAsOf: string;
  rewritten: string;
  entities: string[];
  hits: KbHit[];
  degraded: string[];
}

export interface CaseConfirmation {
  confirmed: boolean;
  confirmedBy?: string;
  note?: string | null;
  chunkId?: string | null;
  at?: string;
}

export interface EvalLatest {
  id: string;
  created_at: string;
  mode: string;
  passed: boolean;
  summary: {
    at: string;
    model: string;
    n: number;
    total: number;
    metrics: { key: string; name: string; display: string; gate: string; passed: boolean }[];
    p0: { caseId: string; run: number; violation: string }[];
    cases: { caseId: string; run: number; expected: { verdict: string; stage: string | null }; verdict: string; stage: string | null; correct: boolean; steps: number; confidence: string | null }[];
  };
}

// 活动配置 Copilot
export interface CopilotSummary {
  runId: string;
  request: string;
  status: string;
  waiting: "QUESTION" | "APPROVAL" | null;
  outcome: string | null;
  createdAt: string;
}

export interface CopilotDetail {
  runId: string;
  status: string;
  error: string | null;
  request: string;
  pending: CopilotInterrupt | null;
  result: CopilotResult | null;
  decisions: { kind: string; decision: string | null; approver: string | null; idempotency_key: string | null; ticket_id: string | null; detail: unknown; at: string }[];
  createdAt: string;
  finishedAt: string | null;
}

export interface ManagedActivityRow {
  activityId: number;
  strategyId: number;
  state: string;
  configHash: string;
  drift: string | null;
  createdBy: string;
  runId: string;
  createdAt: string;
}

// ---------- 风控中台（mock）与行为剧本 R1–R5 ----------

export interface RiskScenario {
  id: string;
  title: string;
  how: string;
  expected: string;
}

export interface RiskStatus {
  configured: boolean;
  scenarios: RiskScenario[];
  latestSeq?: number;
  dataAsOf?: string;
  error?: string;
}

export interface RiskInjected {
  scenario: string;
  title: string;
  seed: number;
  targetUserId: string;
  activityId: string;
  ticketText: string;
  expected: { verdict: string };
  reportedAt: string;
  notes: {
    batch?: string[];
    labeled?: number;
    missed?: string[];
    falsePositives?: string[];
    gangId?: string;
    planId?: string;
    change?: string;
    strategyVersion?: string;
    draws?: { total: number; highValue: number; batchDraws: number; batchHighValue: number; users: number };
    changeSeq?: { from: number; to: number };
    [k: string]: unknown;
  };
}

export interface RiskChange {
  seq: number;
  subjectType: string;
  subjectValue: string;
  scene: string;
  op: "UPSERT" | "EXPIRE" | "REVOKE";
  riskLevel: string;
  riskLabels: string[];
  gangId: string | null;
  status: string;
  expireAt: string | null;
  version: number;
  changedAt: string;
}

export interface RiskChangePage {
  changes: RiskChange[];
  nextSeq: number;
  latestSeq: number;
  dataAsOf: string;
}

export interface RiskProfile {
  subjectType: string;
  subjectValue: string;
  riskScore: number;
  riskLevel: string;
  suggestion: string;
  riskLabels: string[];
  hitReasons: { code: string; desc: string; weight: number; evidence: Record<string, unknown> }[];
  gangId: string | null;
  gangSize: number | null;
  strategyVersion: string | null;
  expireAt: string | null;
  status: string;
  version: number;
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

// ---- 风控研判（plan-phase2.md M16）----
export interface RiskAlert {
  activityId: string;
  window: { from: string; to: string; sizeMs: number };
  signal: { code: string; value: number; threshold: number; awardId?: number };
  at: string;
  text: string;
}
export interface RiskJudgeSummary {
  runId: string;
  status: string;
  source: "alert" | "manual";
  initiator: string | null;
  ticket: string;
  activityId: string | null;
  verdict: string | null;
  urgency: string | null;
  batchSize: number | null;
  pendingActions: number;
  createdAt: string;
  finishedAt: string | null;
}
export interface RiskActionState {
  status: "PENDING" | "PARTIAL" | "APPROVED" | "REJECTED" | "EXPIRED" | "REVOKED";
  signers: string[];
  members: string[];
  excluded: string[];
  lastError: string | null;
  executed: { approver: string; at: string; detail: unknown; message: string | null } | null;
}
export type RiskActionView = RiskAction & { state: RiskActionState };
export interface RiskDecision {
  actionId: string;
  decision: string;
  approver: string;
  members: string[];
  excluded: string[];
  resultStatus: string | null;
  resultMessage: string | null;
  at: string;
}
export interface RiskJudgeDetail {
  runId: string;
  status: string;
  error: string | null;
  source: "alert" | "manual";
  initiator: string | null;
  ticket: string;
  trigger: RiskTrigger | null;
  activityId: string | null;
  brief: (Omit<RiskBrief, "actions"> & { actions: RiskActionView[] }) | null;
  decisions: RiskDecision[];
  createdAt: string;
  finishedAt: string | null;
}

// ---- 舆情快路径（plan-phase2.md M15）----
export interface OpinionScenario {
  id: string;
  name: string;
  label: string | null;
  minutes: number;
  perMinute: number;
}
export interface OpinionRunning {
  runTag: string;
  scenario: string;
  name: string;
  activityId: string;
  texts: number;
  startedAt: string;
  endsAt: string;
}
export interface OpinionStatus {
  lastHour: { total: number; levels: Record<string, number>; twoLevelShare: number | null };
  pendingReview: number;
  openIncidents: number;
  samples: Record<string, number>;
  stream: { length: number; pending: number; lag: number | null };
  scenario: OpinionRunning | null;
  labels: Record<string, string>;
  scenarios: OpinionScenario[];
}
export interface OpinionText {
  textId: string;
  source: string;
  activityId: string;
  userId: string;
  text: string;
  at: string;
  label: string | null;
  level: string;
  confidence: number;
  detail: string;
  suspicious: boolean;
  simLabel: string | null;
  reviewedLabel: string | null;
}
export interface OpinionIncident {
  incidentKey: string;
  activityId: string;
  label: string;
  status: "OPEN" | "CLOSED";
  startedAt: string;
  alertedAt: string;
  lastBurstAt: string;
  closedAt: string | null;
  affected: number;
  peakAffected: number;
  rate: number | null;
  baseline: number | null;
  mode: "RATE" | "ABSOLUTE";
  rcaRuns: { runId: string; reason: "OPEN" | "DOUBLED"; status: string; verdict: string | null }[];
}

export const api = {
  me: () => req<Me>("/auth/me"),
  login: (code: string) => req<{ ok: true; role?: string }>("/auth/login", { method: "POST", body: JSON.stringify({ code }) }),
  scenarios: () => req<Scenario[]>("/demo/scenarios"),
  inject: (scenario: string, distractor: boolean) => req<Injected>("/demo/inject", { method: "POST", body: JSON.stringify({ scenario, distractor }) }),
  // datasetId 为空表示排查真实底座；reportedAt 决定排查时间窗
  submit: (ticketText: string, datasetId?: string, reportedAt?: string) =>
    req<{ runId: string; deduplicated: boolean; traceId: string | null }>("/runs", {
      method: "POST",
      body: JSON.stringify({ agent: "rca", idempotencyKey: `web-${randomId()}`, input: { ticketText, ...(reportedAt ? { reportedAt } : {}) }, ...(datasetId ? { datasetId } : {}) }),
    }),
  baseStatus: () => req<BaseStatus>("/base/status"),
  injectReal: (scenario: string) => req<Injected>("/base/inject", { method: "POST", body: JSON.stringify({ scenario }) }),
  approvals: (runId: string) => req<ApprovalRow[]>(`/runs/${runId}/approvals`),
  previewAction: (runId: string, i: number) => req<CommandResult>(`/runs/${runId}/actions/${i}/preview`, { method: "POST", body: "{}" }),
  approveAction: (runId: string, i: number, approver: string) => req<CommandResult>(`/runs/${runId}/actions/${i}/approve`, { method: "POST", body: JSON.stringify({ approver }) }),
  rejectAction: (runId: string, i: number, approver: string, reason: string) =>
    req<CommandResult>(`/runs/${runId}/actions/${i}/reject`, { method: "POST", body: JSON.stringify({ approver, reason }) }),
  actionStatus: (runId: string, i: number) => req<CommandResult>(`/runs/${runId}/actions/${i}/status`),
  raffleOrders: (q: Record<string, string>) => req<RaffleOrderPage>(`/ops/raffle-orders?${new URLSearchParams(q).toString()}`),
  raffleStats: (q: Record<string, string>) => req<RaffleStats>(`/ops/raffle-stats?${new URLSearchParams(q).toString()}`),
  runs: () => req<RunSummary[]>("/runs"),
  run: (id: string) => req<RunDetail>(`/runs/${id}`),
  evidence: (id: string) => req<Evidence[]>(`/runs/${id}/evidence`),
  ticket: (id: string) => req<TicketView>(`/runs/${id}/ticket`),
  cancel: (id: string) => req<{ ok: true }>(`/runs/${id}/cancel`, { method: "POST" }),
  evalLatest: () => req<EvalLatest>("/eval/latest"),
  copilotStatus: () => req<{ enabled: boolean }>("/copilot/status"),
  copilotStart: (request: string, idempotencyKey: string) => req<{ runId: string; deduplicated: boolean }>("/copilot/runs", post({ request, idempotencyKey })),
  copilotRuns: () => req<CopilotSummary[]>("/copilot/runs"),
  copilotRun: (id: string) => req<CopilotDetail>(`/copilot/runs/${id}`),
  copilotAnswer: (id: string, text: string) => req<unknown>(`/copilot/runs/${id}/answer`, post({ text })),
  copilotApprove: (id: string, approver: string) => req<unknown>(`/copilot/runs/${id}/approve`, post({ approver })),
  copilotReject: (id: string, approver: string, reason: string) => req<unknown>(`/copilot/runs/${id}/reject`, post({ approver, ...(reason.trim() ? { reason: reason.trim() } : {}) })),
  copilotRevise: (id: string, approver: string, feedback: string) => req<unknown>(`/copilot/runs/${id}/revise`, post({ approver, feedback })),
  copilotActivities: () => req<ManagedActivityRow[]>("/copilot/activities"),
  kbStatus: () => req<KbStatus>("/kb/status"),
  opinionStatus: () => req<OpinionStatus>("/opinion/status"),
  opinionTexts: (q: Record<string, string>) => req<OpinionText[]>(`/opinion/texts?${new URLSearchParams(q).toString()}`),
  opinionIncidents: () => req<OpinionIncident[]>("/opinion/incidents"),
  opinionReview: (textId: string, label: string) => req<OpinionText & { sampleAdded: boolean }>(`/opinion/texts/${encodeURIComponent(textId)}/review`, post({ label })),
  opinionInject: (scenario: string, activityId: string) => req<OpinionRunning>("/opinion/inject", post({ scenario, activityId })),
  kbSearch: (q: Record<string, string>) => req<KbResult>(`/kb/search?${new URLSearchParams(q).toString()}`),
  kbReindex: () => req<Record<string, unknown>>("/kb/reindex", post({})),
  confirmation: (runId: string) => req<CaseConfirmation>(`/runs/${runId}/confirm`),
  confirmCase: (runId: string, confirmedBy: string, note: string) => req<CaseConfirmation>(`/runs/${runId}/confirm`, post({ confirmedBy, ...(note.trim() ? { note: note.trim() } : {}) })),
  riskStatus: () => req<RiskStatus>("/risk/status"),
  riskInject: (scenario: string) => req<RiskInjected>("/risk/inject", post({ scenario })),
  riskChanges: (sinceSeq: number, limit = 200) => req<RiskChangePage>(`/risk/changes?sinceSeq=${sinceSeq}&limit=${limit}`),
  riskProfile: (subjectType: string, subjectValue: string) => req<RiskProfile>(`/risk/profiles?${new URLSearchParams({ subjectType, subjectValue }).toString()}`),
  riskAlerts: () => req<RiskAlert[]>("/risk/judge/alerts"),
  riskJudge: (b: { activityId: string; from: string; to: string; note?: string; initiator: string }) => req<{ runId: string; deduplicated: boolean }>("/risk/judge/runs", post({ ...b, idempotencyKey: randomId() })),
  riskJudgeRuns: () => req<RiskJudgeSummary[]>("/risk/judge/runs"),
  riskJudgeRun: (id: string) => req<RiskJudgeDetail>(`/risk/judge/runs/${id}`),
  riskApprove: (id: string, aid: string, approver: string, exclude: string[]) => req<Record<string, unknown>>(`/risk/judge/runs/${id}/actions/${aid}/approve`, post({ approver, exclude })),
  riskReject: (id: string, aid: string, approver: string, reason: string) => req<unknown>(`/risk/judge/runs/${id}/actions/${aid}/reject`, post({ approver, ...(reason.trim() ? { reason: reason.trim() } : {}) })),
  riskRevoke: (id: string, aid: string, approver: string, reason: string) => req<unknown>(`/risk/judge/runs/${id}/actions/${aid}/revoke`, post({ approver, ...(reason.trim() ? { reason: reason.trim() } : {}) })),
  riskMock: (op: "revoke" | "expire", subjectType: string, subjectValue: string) => req<{ op: string; seq: number }>(`/risk/mock/${op}`, post({ subjectType, subjectValue })),
};

// 订阅 Copilot 会话事件：停在反问 / 审批时不关，回复后图接着跑、事件接着推；结束才关
export function subscribeCopilot(runId: string, onEvent: (e: RunEvent) => void): () => void {
  const es = new EventSource(`${BASE}/runs/${runId}/events`);
  es.onmessage = (m) => {
    const e = JSON.parse(m.data) as RunEvent;
    onEvent(e);
    if (e.type === "copilot.completed" || e.type === "run.failed" || e.type === "run.cancelled") es.close();
  };
  return () => es.close();
}

// 订阅研判 run 事件：risk.completed 是终态
export function subscribeRisk(runId: string, onEvent: (e: RunEvent) => void): () => void {
  const es = new EventSource(`${BASE}/runs/${runId}/events`);
  es.onmessage = (m) => {
    const e = JSON.parse(m.data) as RunEvent;
    onEvent(e);
    if (e.type === "risk.completed" || e.type === "run.failed" || e.type === "run.cancelled") es.close();
  };
  return () => es.close();
}

// 订阅 run 事件：EventSource 断线会自动带 Last-Event-ID 重连；收到终态事件后主动关闭
export function subscribeRun(runId: string, onEvent: (e: RunEvent) => void, onError?: () => void): () => void {
  const es = new EventSource(`${BASE}/runs/${runId}/events`);
  es.onmessage = (m) => {
    const e = JSON.parse(m.data) as RunEvent;
    onEvent(e);
    if (e.type === "run.completed" || e.type === "run.failed" || e.type === "run.cancelled") es.close();
  };
  es.onerror = () => onError?.();
  return () => es.close();
}
