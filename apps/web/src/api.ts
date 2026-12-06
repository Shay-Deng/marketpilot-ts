import type { Evidence, RcaReport, RunEvent } from "@marketpilot/contracts";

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
  userReply: { state: "PROCESSING" | "ANSWERED"; reply: string } | null;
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
};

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
