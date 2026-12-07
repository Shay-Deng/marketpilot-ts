import type { RunEvent } from "@marketpilot/contracts";
import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  api,
  type RiskActionView,
  type RiskAlert,
  type RiskJudgeDetail,
  type RiskJudgeSummary,
  subscribeRisk,
} from "./api";
import { emptyRun, reduceRun, type RunView } from "./run-state";

// 风控研判 Agent（plan-phase2.md M16；design §研判与处置）：
//   告警（或员工手动发起）→ 研判过程（工具调用逐条推送）→ 简报（结论、证据、置信度、紧急程度都由代码算或校验）
//   → 批次审批卡：可以勾掉个别账号；和拉新计划有交集的要计划负责人会签；超时按驳回；执行后可以撤销

const VERDICT: Record<string, string> = {
  GANG_REENTRY: "团伙换号回流",
  ACQUISITION_NORMAL: "正常拉新",
  ACQUISITION_FRAUD: "拉新刷量",
  CONFIG_LOOPHOLE: "配置漏洞被利用",
  INCONCLUSIVE: "查不实（不处置）",
};
const ACTION: Record<string, string> = {
  ADD_TO_RISK_LIST: "加入风险名单",
  LINK_RCA: "联动 RCA",
  ADJUST_POLICY: "调整准入策略",
  HOLD_FOR_REVIEW: "待发放复核",
};
const STATE: Record<string, string> = {
  PENDING: "待审批",
  PARTIAL: "会签中",
  APPROVED: "已执行",
  REJECTED: "已驳回",
  EXPIRED: "已超时（按驳回）",
  REVOKED: "已撤销",
};
const EV_TYPE: Record<string, string> = {
  REGISTRATION: "注册",
  DEVICE: "设备",
  GANG_LINK: "团伙关联",
  TIMING: "抽奖节奏",
  ACQUISITION: "拉新计划",
  WIN_RATE: "中奖率",
  OPINION: "舆情",
  NETWORK: "网络",
  PROFILE: "中台画像",
  CONFIG: "配置变更",
};
const DIR: Record<string, string> = { SUSPICIOUS: "可疑", BENIGN: "正常", NEUTRAL: "中性" };
const SOURCE: Record<string, string> = { alert: "告警触发", manual: "手动发起" };

const errText = (x: unknown) => (x instanceof ApiError || x instanceof Error ? x.message : String(x));
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour12: false });

// 剧本执行完时，RiskPage 把活动和时间窗交过来，便于直接发起研判
export interface JudgeSeed {
  activityId: string;
  from: string;
  to: string;
  note: string;
}

export function RiskJudge({ seed }: { seed: JudgeSeed | null }) {
  const [alerts, setAlerts] = useState<RiskAlert[]>([]);
  const [runs, setRuns] = useState<RiskJudgeSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [initiator, setInitiator] = useState("值班风控");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const refresh = useCallback(async () => {
    const [a, r] = await Promise.all([api.riskAlerts().catch(() => []), api.riskJudgeRuns().catch(() => [])]);
    setAlerts(a);
    setRuns(r);
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(t);
  }, [refresh]);

  const start = async (b: { activityId: string; from: string; to: string; note?: string }) => {
    setBusy(true);
    setErr("");
    try {
      const r = await api.riskJudge({ ...b, initiator });
      setSelected(r.runId);
      await refresh();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="card">
        <h3>③ 风控研判</h3>
        <div className="row">
          <label>
            发起人{" "}
            <input value={initiator} maxLength={32} onChange={(e) => setInitiator(e.target.value)} style={{ width: "8em" }} />
          </label>
          {seed && (
            <button className="primary" disabled={busy} onClick={() => void start(seed)}>
              对刚才的剧本发起研判（{hhmm(seed.from)}～{hhmm(seed.to)}）
            </button>
          )}
          <button disabled={busy} onClick={() => void refresh()}>
            刷新
          </button>
        </div>
        <p className="muted">
          流水线的活动信号告警会自动唤醒研判（同一活动 10 分钟内只起一次）；这里也可以手动发起。发起人不能审批自己发起的研判。
        </p>
        {err && <p className="err">{err}</p>}

        <h4>最近的活动信号告警</h4>
        {alerts.length === 0 ? (
          <p className="muted">暂无告警。</p>
        ) : (
          <ul className="facts">
            {alerts.slice(0, 8).map((a, i) => (
              <li key={i}>
                {a.text}{" "}
                <button className="link" disabled={busy} onClick={() => void start({ activityId: a.activityId, from: new Date(Date.parse(a.window.to) - 10 * 60_000).toISOString(), to: a.window.to, note: a.text.slice(0, 150) })}>
                  手动研判
                </button>
              </li>
            ))}
          </ul>
        )}

        <h4>研判记录</h4>
        {runs.length === 0 ? (
          <p className="muted">还没有研判。</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>来源</th>
                <th>活动</th>
                <th>状态</th>
                <th>结论</th>
                <th>紧急</th>
                <th>批次</th>
                <th>待审批</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.runId} className={r.runId === selected ? "active" : ""} onClick={() => setSelected(r.runId)} style={{ cursor: "pointer" }}>
                  <td>{hhmm(r.createdAt)}</td>
                  <td>
                    {SOURCE[r.source]}
                    {r.initiator ? `（${r.initiator}）` : ""}
                  </td>
                  <td>
                    <code>{r.activityId ?? "-"}</code>
                  </td>
                  <td>{r.status}</td>
                  <td>{r.verdict ? VERDICT[r.verdict] ?? r.verdict : "-"}</td>
                  <td>{r.urgency ?? "-"}</td>
                  <td>{r.batchSize ?? "-"}</td>
                  <td>{r.pendingActions || ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {selected && <JudgeDetail key={selected} runId={selected} onChange={() => void refresh()} />}
    </>
  );
}

function JudgeDetail({ runId, onChange }: { runId: string; onChange: () => void }) {
  const [view, setView] = useState<RunView>(emptyRun);
  const [detail, setDetail] = useState<RiskJudgeDetail | null>(null);
  const load = useCallback(async () => setDetail(await api.riskJudgeRun(runId)), [runId]);

  useEffect(() => {
    void load();
    return subscribeRisk(runId, (e: RunEvent) => {
      setView((v) => reduceRun(v, e));
      if (e.type === "risk.completed" || e.type === "run.failed") {
        void load();
        onChange();
      }
    });
  }, [runId, load, onChange]);

  const brief = detail?.brief;
  return (
    <div className="run-grid judge-detail">
      <section className="card">
        <h3>研判过程</h3>
        <div className="meta">
          <code>{runId}</code> · {detail?.ticket}
        </div>
        <ol className="steps">
          {view.steps.map((s) => (
            <li key={s.key} className="step">
              <div className="step-title">
                {s.title}
                {s.round ? <span className="muted"> · 第 {s.round} 轮</span> : null}
              </div>
              {s.notes && <div className="notes">{s.notes.trim()}</div>}
              {s.tools.length > 0 && (
                <ul className="tools">
                  {s.tools.map((t) => (
                    <li key={t.callId} className={`tool ${t.status}`}>
                      <span className="dot" />
                      <code>{t.tool}</code>
                      {t.durationMs !== undefined && <span className="muted"> {t.durationMs}ms</span>}
                      {t.errorCode && <span className="err"> {t.errorCode}</span>}
                      <div className="tool-summary">{t.summary ?? t.reason ?? "调用中…"}</div>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
          {view.status === "running" && <li className="step pending">…</li>}
        </ol>
        {view.error && <p className="err">{view.error}</p>}
      </section>

      <section className="card report-card">
        <h3>研判简报</h3>
        {!brief ? (
          <p className="muted">{detail?.error ?? "研判结束后显示在这里。结论要引用证据、过代码校验；置信度和紧急程度由代码算。"}</p>
        ) : (
          <div className="report">
            <div className="verdict-row">
              <span className={`verdict ${brief.verdict}`}>{VERDICT[brief.verdict] ?? brief.verdict}</span>
              <span className={`conf ${brief.confidence}`}>置信度 {brief.confidence === "high" ? "高" : brief.confidence === "medium" ? "中" : "低"}</span>
              <span className="conf">{brief.urgency}</span>
              <span className="muted">批次 {brief.batchSize} 个账号</span>
            </div>
            <p className="muted">{brief.urgencyReason}</p>
            {brief.summary && <p>{brief.summary}</p>}
            {!brief.validation.passed || brief.validation.downgraded ? (
              <p className="err">
                校验：{brief.validation.downgraded ? "模型结论没过校验，已改判为查不实。" : ""}
                {brief.validation.issues.join("；")}
              </p>
            ) : null}
            <h4>引用的证据</h4>
            <ul className="evidence">
              {brief.evidence.map((e) => (
                <li key={e.evidenceId}>
                  <span className={`lv ${e.direction === "SUSPICIOUS" ? "lv1" : e.direction === "BENIGN" ? "lv3" : "lv2"}`}>{DIR[e.direction]}</span>
                  <span className="kind">{EV_TYPE[e.type] ?? e.type}</span>
                  <span>{e.summary}</span>
                </li>
              ))}
            </ul>
            {brief.hypotheses.length > 0 && (
              <>
                <h4>研判中提过的假设</h4>
                <ul className="facts">
                  {brief.hypotheses.map((h, i) => (
                    <li key={i}>{h}</li>
                  ))}
                </ul>
              </>
            )}
            {brief.unknowns.length > 0 && (
              <>
                <h4>没查清的</h4>
                <ul className="facts">
                  {brief.unknowns.map((u, i) => (
                    <li key={i}>{u}</li>
                  ))}
                </ul>
              </>
            )}
            <h4>处置（都要人工审批）</h4>
            {brief.actions.length === 0 ? (
              <p className="muted">这个结论不需要处置。</p>
            ) : (
              brief.actions.map((a) => <ActionCard key={a.actionId} runId={runId} a={a} initiator={detail?.initiator ?? null} onDone={() => void load().then(onChange)} />)
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function ActionCard({ runId, a, initiator, onDone }: { runId: string; a: RiskActionView; initiator: string | null; onDone: () => void }) {
  const st = a.state;
  const open = st.status === "PENDING" || st.status === "PARTIAL";
  // 会签的第二个人默认填计划负责人
  const [approver, setApprover] = useState(st.status === "PARTIAL" && a.coSigner ? a.coSigner : "风控主管");
  const [excluded, setExcluded] = useState<Set<string>>(new Set(st.excluded));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const editable = open && st.signers.length === 0 && a.type === "ADD_TO_RISK_LIST";
  const remaining = Date.parse(a.expiresAt) - Date.now();

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg("");
    try {
      const r = (await fn()) as { message?: string; status?: string } | undefined;
      setMsg(r?.message ?? r?.status ?? "完成");
      onDone();
    } catch (x) {
      setMsg(errText(x));
    } finally {
      setBusy(false);
    }
  };
  const toggle = (u: string) =>
    setExcluded((s) => {
      const n = new Set(s);
      if (n.has(u)) n.delete(u);
      else n.add(u);
      return n;
    });

  return (
    <div className="approval">
      <div className="root-head">
        {ACTION[a.type] ?? a.type} · <b>{STATE[st.status]}</b>
        {a.requiredApprovals === 2 && (
          <span className="muted">
            {" "}
            · 需两人会签{a.coSigner ? `（含拉新计划负责人「${a.coSigner}」）` : ""}，已签：{st.signers.join("、") || "无"}
          </span>
        )}
        {open && <span className="muted"> · 剩余 {Math.max(0, Math.round(remaining / 60_000))} 分钟</span>}
      </div>
      <p>{a.summary}</p>
      {a.members.length > 0 && (
        <details open={a.members.length <= 20}>
          <summary>
            成员 {st.members.length} 个{st.excluded.length + (editable ? excluded.size : 0) > 0 ? `（勾掉 ${editable ? excluded.size : st.excluded.length} 个）` : ""}
          </summary>
          <ul className="members">
            {a.members.map((u) => (
              <li key={u}>
                {editable && <input type="checkbox" checked={!excluded.has(u)} onChange={() => toggle(u)} />}
                <code className={!editable && !st.members.includes(u) ? "muted" : ""}>{u}</code> <span className="muted">{a.memberReasons[u] ?? ""}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {st.lastError && <p className="err">上次执行失败：{st.lastError}（可以勾掉部分账号后重新审批）</p>}
      {st.executed && (
        <p className="muted">
          {st.executed.approver} 于 {hhmm(st.executed.at)} 批准：{st.executed.message ?? ""}
          {typeof st.executed.detail === "object" && st.executed.detail && "rcaRunId" in st.executed.detail ? `（RCA ${String((st.executed.detail as { rcaRunId: string }).rcaRunId)}）` : ""}
        </p>
      )}
      {(open || (st.status === "APPROVED" && a.type === "ADD_TO_RISK_LIST")) && (
        <div className="row">
          <label>
            审批人 <input value={approver} maxLength={32} onChange={(e) => setApprover(e.target.value)} style={{ width: "8em" }} />
          </label>
          <input placeholder="意见（可选）" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
          {open && (
            <>
              <button className="primary" disabled={busy || approver === initiator} title={approver === initiator ? "发起人不能审批自己发起的研判" : ""} onClick={() => void act(() => api.riskApprove(runId, a.actionId, approver, editable ? [...excluded] : []))}>
                {a.requiredApprovals === 2 && st.signers.length === 0 ? "签字（第 1 人）" : "批准执行"}
              </button>
              <button disabled={busy} onClick={() => void act(() => api.riskReject(runId, a.actionId, approver, reason))}>
                驳回
              </button>
            </>
          )}
          {st.status === "APPROVED" && a.type === "ADD_TO_RISK_LIST" && (
            <button disabled={busy} onClick={() => void act(() => api.riskRevoke(runId, a.actionId, approver, reason))}>
              撤销（移出名单和黑名单）
            </button>
          )}
        </div>
      )}
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}
