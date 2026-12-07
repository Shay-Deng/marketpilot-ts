import type { RcaReport, RunEvent } from "@marketpilot/contracts";

// 把 SSE 事件流折叠成页面要展示的视图：步骤 → 工具调用 / 模型的思考；按 seq 去重，重连后重复的事件直接丢掉

export interface ToolCallView {
  callId: string;
  tool: string;
  args: unknown;
  reason?: string;
  status: "running" | "ok" | "error";
  errorCode?: string;
  summary?: string;
  durationMs?: number;
  evidenceIds: string[];
}

export interface StepView {
  key: string;
  step: string;
  title: string;
  round?: number;
  tools: ToolCallView[];
  notes: string;
}

export interface RunView {
  lastSeq: number;
  status: "running" | "completed" | "failed" | "cancelled";
  steps: StepView[];
  report?: RcaReport;
  stats?: { steps: number; modelRounds: number; durationMs: number };
  error?: string;
  traceId?: string;
}

export const emptyRun = (): RunView => ({ lastSeq: 0, status: "running", steps: [] });

function lastStep(v: RunView): StepView {
  const s = v.steps[v.steps.length - 1];
  if (s) return s;
  const fresh: StepView = { key: "start", step: "start", title: "开始", tools: [], notes: "" };
  v.steps.push(fresh);
  return fresh;
}

export function reduceRun(prev: RunView, e: RunEvent): RunView {
  if (e.seq <= prev.lastSeq) return prev;
  const v: RunView = { ...prev, lastSeq: e.seq, steps: prev.steps.map((s) => ({ ...s, tools: [...s.tools] })) };
  switch (e.type) {
    case "run.started":
      if (e.payload.traceId) v.traceId = e.payload.traceId;
      break;
    case "step.started":
      v.steps.push({ key: `${e.seq}`, step: e.payload.step, title: e.payload.title, ...(e.payload.round !== undefined ? { round: e.payload.round } : {}), tools: [], notes: "" });
      break;
    case "tool.called":
      lastStep(v).tools.push({ callId: e.payload.callId, tool: e.payload.tool, args: e.payload.args, ...(e.payload.reason ? { reason: e.payload.reason } : {}), status: "running", evidenceIds: [] });
      break;
    case "tool.result": {
      for (const s of [...v.steps].reverse()) {
        const t = s.tools.find((x) => x.callId === e.payload.callId && x.status === "running");
        if (!t) continue;
        t.status = e.payload.ok ? "ok" : "error";
        t.summary = e.payload.summary;
        t.durationMs = e.payload.durationMs;
        t.evidenceIds = e.payload.evidenceIds;
        if (e.payload.errorCode) t.errorCode = e.payload.errorCode;
        break;
      }
      break;
    }
    case "message.delta": {
      const s = lastStep(v);
      s.notes += e.payload.text;
      break;
    }
    case "run.completed":
      v.status = "completed";
      v.report = e.payload.report;
      v.stats = e.payload.stats;
      break;
    case "risk.completed":
      v.status = "completed";
      v.stats = { steps: v.steps.length, modelRounds: 0, durationMs: e.payload.durationMs };
      break;
    case "run.failed":
      v.status = "failed";
      v.error = e.payload.message;
      break;
    case "run.cancelled":
      v.status = "cancelled";
      break;
    default:
      break;
  }
  return v;
}
