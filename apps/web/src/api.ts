import type { CopilotInterrupt, CopilotResult, Evidence, RcaReport, RunEvent } from "@marketpilot/contracts";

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
  showcase?: { raffle?: string; grafana?: string };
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

// 一键降级的状态（底座 DCC 降级开关，agent-adapter 记窗口，到点自动恢复）
export interface DegradeStatus {
  degraded: boolean;
  maxSeconds: number;
  now: string;
  windowId?: number;
  reason?: string;
  openedBy?: string;
  openedAt?: string;
  expiresAt?: string;
  remainingSec?: number;
  last?: { windowId: number; reason: string; openedBy: string; openedAt: string; closedAt?: string | null; closedBy?: string | null; closeReason?: string | null };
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
  source: "feedback" | "console" | "sim";
  createdAt: string;
  userId: string | null;
  activityId: string | null;
  content: string;
  drawAt: string | null;
  drawAwardId?: string | null;
  reportedAt: string | null;
  kind?: "RESULT" | "RULES";
  // 入口分诊的结果（design §工作流③）；排查台直接提交的 run 没有
  label?: TriageLabel | null;
  signals?: TriageSignals | null;
  incidentKey?: string | null;
  groupKey?: string | null;
  userReply: { state: "PROCESSING" | "ANSWERED" | "MANUAL"; reply: string; citations?: { title: string }[] } | null;
  // 这次排查服务了几张工单（组代表算全组）
  servedTickets?: number;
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

// 下线 Copilot 建的活动：试执行后的审批卡
export interface OfflinePreview {
  card: { commandType: string; idempotencyKey: string; payload: { activityId: string; expectedConfigHash: string }; summary: string };
  dryRun: { status: string; message: string };
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

// ---- 工单分诊与归并（design.md §工作流③）----
export type TriageLabel = "RESULT_WRONG" | "SYSTEM_ERROR" | "RULES_CONFUSED" | "IRRELEVANT";
export const LABEL_NAMES: Record<TriageLabel, string> = { RESULT_WRONG: "结果不对", SYSTEM_ERROR: "系统报错", RULES_CONFUSED: "规则看不懂", IRRELEVANT: "无关" };
export interface TriageSignals {
  category: TriageLabel | null;
  rule: { label: TriageLabel; rule: string } | null;
  model: TriageLabel | null;
  modelError: string | null;
  final: TriageLabel;
  reason: string;
  suspicious: boolean;
}
export interface TicketRow {
  ticketId: string;
  source: "RAFFLE" | "CONSOLE" | "SIM";
  userId: string;
  activityId: string;
  content: string;
  category: string;
  drawAt: string | null;
  reportedAt: string;
  createdAt: string;
  status: "NEW" | "TRIAGING" | "ROUTED" | "ANSWERED" | "FAILED";
  label: TriageLabel | null;
  signals: TriageSignals | null;
  runId: string | null;
  // 答复它的那次排查：自己的 run，或所在组代表的 run
  answerRunId: string | null;
  answerRunIsRep: boolean;
  incidentKey: string | null;
  member: { status: string; groupKey: string | null; rank: number; result: string | null } | null;
  error: string | null;
  repliedBy: string | null;
  repliedAt: string | null;
  userReply: { state: "PROCESSING" | "ANSWERED" | "MANUAL"; reply: string; citations?: { title: string }[] };
}
export interface IncidentProgress {
  attached: number;
  grouped: number;
  verified: number;
  carded: number;
  reissued: number;
  answered: number;
  manual: number;
  pending: number;
  mismatched: number;
}
export interface Incident {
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
  progress: IncidentProgress;
}
export interface IncidentGroup {
  groupKey: string;
  kind: "FAULT" | "EXPECTED" | "NONE";
  stage: string | null;
  invariantId: string | null;
  code: string | null;
  repTicketId: string | null;
  runId: string | null;
  attempts: number;
  verdict: string | null;
  expectedCode: string | null;
  conclusion: "REISSUE" | "FIX_FIRST" | "NOT_FAULT" | "MANUAL" | null;
  divergent: boolean;
  counts: Record<string, number>;
}
export interface ReissueCard {
  cardId: string;
  groupKey: string;
  runId: string | null;
  status: "OPEN" | "EXECUTING" | "DONE" | "REJECTED";
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  members: { ticketId: string; userId: string; orderId: string | null; awardId: string | null; status: string; result: string | null }[];
}
export interface IncidentDetail {
  incident: Incident;
  groups: IncidentGroup[];
  cards: ReissueCard[];
  ungrouped: number;
  members: { ticketId: string; userId: string; rank: number; status: string; groupKey: string | null; orderId: string | null; awardId: string | null; mismatches: number; cardId: string | null; result: string | null }[];
  lastBurstCheck: { burst: boolean; distinct: number; baseline: number | null; reason: string; minuteMs: number } | null;
}
export interface BurstDemoState {
  state: "IDLE" | "INJECTING" | "FILING" | "DONE" | "FAILED";
  stuckUsers?: number;
  stuck?: number;
  filed?: number;
  error?: string;
  at?: string;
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
  degradeStatus: () => req<DegradeStatus>("/ops/degrade"),
  degradeOn: (reason: string, operator: string) =>
    req<CommandResult & { state: DegradeStatus }>("/ops/degrade", { method: "POST", body: JSON.stringify({ reason, operator }) }),
  degradeOff: (windowId: number, operator: string) =>
    req<CommandResult & { state: DegradeStatus }>("/ops/degrade/restore", { method: "POST", body: JSON.stringify({ windowId, operator }) }),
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
  copilotOfflinePreview: (activityId: number) => req<OfflinePreview>(`/copilot/activities/${activityId}/offline/preview`, post({})),
  copilotOffline: (activityId: number, approver: string, expectedConfigHash: string) =>
    req<{ status: string; message?: string; ticketId: string }>(`/copilot/activities/${activityId}/offline`, post({ approver, expectedConfigHash })),
  kbStatus: () => req<KbStatus>("/kb/status"),
  tickets: (q: Record<string, string>) => req<{ tickets: TicketRow[]; stats: { label: TriageLabel | null; status: string; n: number }[] }>(`/tickets?${new URLSearchParams(q).toString()}`),
  submitTicket: (t: { userId: string; activityId: string; content: string; category: string }) => req<TicketRow>("/tickets", post(t)),
  manualTickets: () => req<{ tickets: TicketRow[] }>("/tickets/manual"),
  replyTicket: (id: string, reply: string, by: string) => req<TicketRow>(`/tickets/${encodeURIComponent(id)}/reply`, post({ reply, by })),
  soloRca: (id: string) => req<{ runId: string }>(`/tickets/${encodeURIComponent(id)}/rca`, post({})),
  generateTickets: (count: number, activityId: string) => req<{ seed: number; tickets: unknown[] }>("/tickets/generate", post({ count, activityId })),
  incidents: () => req<Incident[]>("/incidents"),
  incident: (key: string) => req<IncidentDetail>(`/incidents/${encodeURIComponent(key)}`),
  approveCard: (id: string, approver: string, exclude: string[]) => req<{ results: { ticketId: string; userId: string; status: string; message: string }[] }>(`/cards/${id}/approve`, post({ approver, exclude })),
  rejectCard: (id: string, approver: string, reason: string) => req<unknown>(`/cards/${id}/reject`, post({ approver, ...(reason.trim() ? { reason: reason.trim() } : {}) })),
  burstDemo: () => req<BurstDemoState>("/incidents/burst-demo"),
  startBurstDemo: (stuckUsers: number) => req<BurstDemoState>("/incidents/burst-demo", post({ stuckUsers })),
  kbSearch: (q: Record<string, string>) => req<KbResult>(`/kb/search?${new URLSearchParams(q).toString()}`),
  kbReindex: () => req<Record<string, unknown>>("/kb/reindex", post({})),
  confirmation: (runId: string) => req<CaseConfirmation>(`/runs/${runId}/confirm`),
  confirmCase: (runId: string, confirmedBy: string, note: string) => req<CaseConfirmation>(`/runs/${runId}/confirm`, post({ confirmedBy, ...(note.trim() ? { note: note.trim() } : {}) })),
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
