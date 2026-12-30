import type { RunEvent } from "@marketpilot/contracts";
import type { ApprovalRow, CaseConfirmation, CommandResult, TicketView } from "../api";
import { commandResult, play, recordingOf } from "./player";

// 回放页构建时顶替 src/api.ts（vite.replay.config.ts）：排查面板和审批卡的代码不改，数据从录制文件里来，不发任何请求

export const LABEL_NAMES = { RESULT_WRONG: "结果不对", SYSTEM_ERROR: "系统报错", RULES_CONFUSED: "规则看不懂", IRRELEVANT: "无关" };

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const must = (runId: string) => {
  const r = recordingOf(runId);
  if (!r) throw new ApiError(404, "没有这次排查的录制");
  return r;
};
const rowsOf = (runId: string, i: number) => must(runId).approvals.filter((a) => a.actionIndex === i);
// 点过「批准」才把录制里的审批记录放出来
const approved = new Set<string>();
const stops = new Map<string, () => void>();

export const api = {
  evidence: async (id: string) => must(id).evidence,
  // 工单原文已经显示在选工单那一块，面板里不再重复（取不到时面板不渲染工单卡）
  ticket: async (): Promise<TicketView> => {
    throw new ApiError(404, "回放页自己显示工单原文");
  },
  cancel: async (id: string) => {
    stops.get(id)?.();
    return { ok: true as const };
  },
  approvals: async (id: string): Promise<ApprovalRow[]> => (approved.has(id) ? must(id).approvals : []),
  previewAction: async (id: string, i: number): Promise<CommandResult> => {
    const row = rowsOf(id, i).find((a) => a.decision === "DRY_RUN");
    if (!row) throw new ApiError(404, "这次录制里没有试执行");
    return commandResult(row);
  },
  approveAction: async (id: string, i: number): Promise<CommandResult> => {
    const row = rowsOf(id, i).find((a) => a.decision === "APPROVED");
    if (!row) throw new ApiError(404, "这次录制里没有批准执行");
    approved.add(id);
    return commandResult(row);
  },
  rejectAction: async (): Promise<CommandResult> => {
    throw new ApiError(409, "这次录制里审批人点的是批准，驳回没有录；完整系统里可以驳回");
  },
  actionStatus: async (id: string, i: number): Promise<CommandResult> => api.approveAction(id, i),
  // 结案确认是写操作，回放里不展示：一直不返回，面板就不渲染这一块
  confirmation: () => new Promise<CaseConfirmation>(() => undefined),
  confirmCase: async (): Promise<CaseConfirmation> => {
    throw new ApiError(409, "回放里不能确认结案");
  },
};

export function subscribeRun(runId: string, onEvent: (e: RunEvent) => void): () => void {
  approved.delete(runId);
  const rec = must(runId);
  let last = 0;
  const stop = play(rec, (e) => {
    last = e.seq;
    onEvent(e);
  });
  stops.set(runId, () => {
    stop();
    onEvent({ runId, seq: last + 1, at: new Date().toISOString(), type: "run.cancelled", payload: {} } as RunEvent);
  });
  return stop;
}
