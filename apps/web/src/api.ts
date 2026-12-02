import type { Evidence, RcaReport, RunEvent } from "@marketpilot/contracts";

// gateway 客户端：开发时 Vite 把 /api 代理到 :3000，生产由 Caddy 转发

const BASE = "/api";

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
}

export interface Scenario {
  id: string;
  title: string;
}

export interface Injected {
  datasetId: string;
  scenario: string;
  title: string;
  distractor: boolean;
  seed: number;
  targetUserId: string;
  activityId: string;
  ticketText: string;
  dataAsOf: string;
  expected: { verdict: string; stage: string | null; code: string; keyEvidence: string[] };
}

export interface RunSummary {
  runId: string;
  status: string;
  createdAt: string;
  ticket: string;
  verdict: string | null;
  datasetId: string | null;
}

export interface RunDetail {
  runId: string;
  status: string;
  report: RcaReport | null;
  datasetId: string | null;
  traceId: string | null;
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
  login: (code: string) => req<{ ok: true }>("/auth/login", { method: "POST", body: JSON.stringify({ code }) }),
  scenarios: () => req<Scenario[]>("/demo/scenarios"),
  inject: (scenario: string, distractor: boolean) => req<Injected>("/demo/inject", { method: "POST", body: JSON.stringify({ scenario, distractor }) }),
  submit: (ticketText: string, datasetId: string) =>
    req<{ runId: string; deduplicated: boolean; traceId: string | null }>("/runs", {
      method: "POST",
      body: JSON.stringify({ agent: "rca", idempotencyKey: `web-${crypto.randomUUID()}`, input: { ticketText }, datasetId }),
    }),
  runs: () => req<RunSummary[]>("/runs"),
  run: (id: string) => req<RunDetail>(`/runs/${id}`),
  evidence: (id: string) => req<Evidence[]>(`/runs/${id}/evidence`),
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
