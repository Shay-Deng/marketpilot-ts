import type { RcaAction } from "@marketpilot/contracts";
import { useEffect, useState } from "react";
import { ApiError, type ApprovalRow, api, type CommandResult } from "./api";

// 审批卡（design.md §补偿动作）：打开时先试执行一次（命令网关做全部前置检查，不落库）→ 人工批准 → gateway 签发绑定参数哈希的一次性票据
// → Java 命令网关验票、过健康门禁、按幂等键执行、回读核对。驳回只记一笔，不调底座

const STATUS_LABEL: Record<string, string> = {
  ACCEPTED: "已受理",
  DONE: "已完成",
  ALREADY_DONE: "已完成过（幂等）",
  REJECTED: "被拒绝",
  FAILED: "失败",
};

const PAYLOAD_LABEL: Record<string, string> = { userId: "用户", activityId: "活动", orderId: "订单", awardId: "奖品" };

export function ApprovalCard({ runId, index, action }: { runId: string; index: number; action: RcaAction }) {
  const [preview, setPreview] = useState<CommandResult | null>(null);
  const [result, setResult] = useState<CommandResult | null>(null);
  const [history, setHistory] = useState<ApprovalRow[]>([]);
  const [approver, setApprover] = useState("值班运营");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const refreshHistory = () =>
    api
      .approvals(runId)
      .then((rows) => setHistory(rows.filter((r) => r.actionIndex === index && r.decision !== "DRY_RUN")))
      .catch(() => undefined);

  useEffect(() => {
    void api
      .previewAction(runId, index)
      .then(setPreview)
      .catch((x: unknown) => setErr(x instanceof ApiError || x instanceof Error ? x.message : String(x)));
    void refreshHistory();
  }, [runId, index]);

  const run = async (fn: () => Promise<CommandResult>) => {
    setBusy(true);
    setErr("");
    try {
      setResult(await fn());
    } catch (x) {
      setErr(x instanceof ApiError || x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
      void refreshHistory();
    }
  };

  const decided = history.find((h) => h.decision === "APPROVED" && (h.status === "DONE" || h.status === "ALREADY_DONE"));
  const last = result ?? (history.length ? { status: history[history.length - 1]!.status as CommandResult["status"], message: history[history.length - 1]!.message ?? "" } : null);

  return (
    <div className="approval">
      <div className="approval-head">
        <b>审批卡</b> <code>{action.type}</code>
        <span className="tag">高风险 · 需审批</span>
      </div>
      <p className="muted">{action.description}</p>
      <dl className="kv">
        {Object.entries(action.payload ?? {}).map(([k, v]) => (
          <div key={k}>
            <dt>{PAYLOAD_LABEL[k] ?? k}</dt>
            <dd>
              <code>{v}</code>
            </dd>
          </div>
        ))}
        <div>
          <dt>幂等键</dt>
          <dd>
            <code>{action.idempotencyKey}</code>
          </dd>
        </div>
      </dl>
      <div className={`precheck ${preview?.status === "ACCEPTED" ? "ok" : preview ? "bad" : ""}`}>
        试执行：{preview ? `${STATUS_LABEL[preview.status] ?? preview.status} · ${preview.message ?? ""}` : "检查中…"}
      </div>
      {!decided && (
        <div className="row">
          <input className="approver" value={approver} onChange={(e) => setApprover(e.target.value)} maxLength={32} placeholder="审批人" />
          <button className="primary" disabled={busy || !approver.trim()} onClick={() => void run(() => api.approveAction(runId, index, approver))}>
            批准并执行
          </button>
          <button disabled={busy} onClick={() => void run(() => api.rejectAction(runId, index, approver, "审批人驳回"))}>
            驳回
          </button>
          {last?.status === "ACCEPTED" && (
            <button className="link" disabled={busy} onClick={() => void run(() => api.actionStatus(runId, index))}>
              刷新状态
            </button>
          )}
        </div>
      )}
      {last && (
        <div className={`precheck ${last.status === "DONE" || last.status === "ALREADY_DONE" ? "ok" : last.status === "ACCEPTED" ? "" : "bad"}`}>
          执行结果：{STATUS_LABEL[last.status] ?? last.status} · {last.message}
          {result?.ticketId && (
            <span className="muted">
              {" "}
              · 票据 <code>{result.ticketId}</code>
            </span>
          )}
        </div>
      )}
      {err && <p className="err">{err}</p>}
      {history.length > 0 && (
        <ul className="approval-log">
          {history.map((h) => (
            <li key={`${h.at}-${h.decision}`}>
              {new Date(h.at).toLocaleTimeString()} · {h.approver} · {h.decision === "APPROVED" ? "批准" : "驳回"} → {STATUS_LABEL[h.status ?? ""] ?? h.status}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
