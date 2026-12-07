import type { Evidence, RcaReport } from "@marketpilot/contracts";
import { useEffect, useMemo, useState } from "react";
import { ApprovalCard } from "./Approval";
import { api, type CaseConfirmation, LABEL_NAMES, subscribeRun, type TicketView } from "./api";
import { emptyRun, reduceRun, type RunView, type StepView } from "./run-state";

// 一次排查的实时视图：左边是步骤和工具调用，右边是报告和证据

const VERDICT_LABEL: Record<string, string> = {
  ROOT_CAUSE_FOUND: "找到根因",
  NO_ISSUE: "不是故障",
  INCONCLUSIVE: "证据不足",
};

const KIND_LABEL: Record<string, string> = {
  RAW: "原始记录",
  BREAK: "断点",
  EXPECTED_OUTCOME: "预期结果",
  NO_BREAK: "无断点",
  STAGE_STATS: "同时段聚合",
  CHANGE: "变更关联",
  CONFIG_DEFECT: "配置缺陷",
};

function kindOf(e: Evidence | undefined): string {
  const k = (e?.payload as { kind?: string } | undefined)?.kind;
  return k ?? "RAW";
}

// realBase：run 排查的是真实底座时，报告里的可执行动作出审批卡
export function RunPanel({ runId, realBase = false }: { runId: string; realBase?: boolean }) {
  const [view, setView] = useState<RunView>(emptyRun);
  const [evidence, setEvidence] = useState<Evidence[]>([]);
  const [open, setOpen] = useState<Evidence | null>(null);
  const [reconnecting, setReconnecting] = useState(false);

  useEffect(() => {
    setView(emptyRun());
    setEvidence([]);
    return subscribeRun(
      runId,
      (e) => {
        setReconnecting(false);
        setView((v) => reduceRun(v, e));
      },
      () => setReconnecting(true),
    );
  }, [runId]);

  // 有新证据时刷新证据库（工具结果事件里带 evidenceId）
  const evidenceCount = useMemo(() => view.steps.reduce((n, s) => n + s.tools.reduce((m, t) => m + t.evidenceIds.length, 0), 0), [view.steps]);
  useEffect(() => {
    void api
      .evidence(runId)
      .then(setEvidence)
      .catch(() => undefined);
  }, [runId, evidenceCount, view.status]);
  const byId = useMemo(() => new Map(evidence.map((e) => [e.evidenceId, e])), [evidence]);

  // 工单原文：排查结束后再取一次，拿到回给用户的最终答复
  const [ticket, setTicket] = useState<TicketView | null>(null);
  useEffect(() => {
    void api
      .ticket(runId)
      .then(setTicket)
      .catch(() => undefined);
  }, [runId, view.status]);

  return (
    <div className="run">
      {ticket && <TicketCard t={ticket} />}
      <section className="card timeline">
        <header className="card-head">
          <h3>排查过程</h3>
          <span className={`pill ${view.status}`}>{view.status === "running" ? (reconnecting ? "重连中…" : "进行中") : view.status === "completed" ? "已完成" : view.status === "failed" ? "失败" : "已取消"}</span>
          {view.status === "running" && (
            <button className="link" onClick={() => void api.cancel(runId)}>
              取消
            </button>
          )}
        </header>
        <div className="meta">
          run <code>{runId}</code>
          {view.traceId && (
            <>
              {" "}
              · trace <code>{view.traceId.slice(0, 12)}…</code>
            </>
          )}
          {view.stats && (
            <>
              {" "}
              · {view.stats.steps} 步 · 模型 {view.stats.modelRounds} 次 · {(view.stats.durationMs / 1000).toFixed(1)} 秒
            </>
          )}
        </div>
        <ol className="steps">
          {view.steps.map((s) => (
            <Step key={s.key} s={s} byId={byId} onOpen={setOpen} />
          ))}
          {view.status === "running" && <li className="step pending">…</li>}
        </ol>
      </section>

      <section className="card report-card">
        <header className="card-head">
          <h3>排查报告</h3>
        </header>
        {view.report ? <Report report={view.report} byId={byId} onOpen={setOpen} runId={runId} realBase={realBase} /> : view.error ? <p className="err">{view.error}</p> : <p className="muted">报告生成后显示在这里。结论、置信度和处置建议都经过代码校验。</p>}
      </section>

      {open && (
        <div className="drawer-mask" onClick={() => setOpen(null)}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <header className="card-head">
              <h3>
                <span className={`lv lv${open.level}`}>L{open.level}</span> {KIND_LABEL[kindOf(open)] ?? kindOf(open)}
              </h3>
              <button className="link" onClick={() => setOpen(null)}>
                关闭
              </button>
            </header>
            <p>{open.summary}</p>
            <div className="meta">
              <code>{open.evidenceId}</code> · 来源 {open.source}
              {open.stage ? ` · ${open.stage}` : ""}
            </div>
            <pre>{JSON.stringify(open.payload, null, 2)}</pre>
          </aside>
        </div>
      )}
    </div>
  );
}

const hms = (iso: string) => new Date(iso).toLocaleTimeString();

// 用户原话：运营先看用户到底说了什么、问的是哪一次抽奖、最后回了他什么，再看排查过程
function TicketCard({ t }: { t: TicketView }) {
  const feedback = t.source === "feedback";
  return (
    <section className="card ticket-card">
      <header className="card-head">
        <h3>{feedback ? "用户原话" : "工单原文"}</h3>
        <span className="muted">
          {feedback ? "来自抽奖页的用户反馈" : t.source === "sim" ? "仿真用户提交的工单" : "排查台提交的工单"} · {new Date(t.createdAt).toLocaleString()}
          {t.userId && (
            <>
              {" "}
              · 用户 <code>{t.userId}</code>
            </>
          )}
          {t.activityId && (
            <>
              {" "}
              · 活动 <code>{t.activityId}</code>
            </>
          )}
        </span>
      </header>
      <blockquote className="ticket-quote">{t.content}</blockquote>
      <div className="meta">
        {t.drawAt
          ? `针对 ${hms(t.drawAt)} 的那一次抽奖${t.drawAwardId ? `（页面显示抽中奖品 #${t.drawAwardId}）` : ""}：只看这一笔订单，结论只针对这一次`
          : `没有指明哪一次抽奖：排查${t.reportedAt ? ` ${hms(t.reportedAt)} 之前` : "提交前"} 24 小时内的整条链路`}
      </div>
      {t.label && (
        <div className="meta">
          入口分诊：<b>{LABEL_NAMES[t.label]}</b>
          {t.signals && <span className="muted"> · {t.signals.reason}</span>}
          {t.groupKey && t.groupKey !== "NONE" && (
            <>
              {" "}
              · 这次排查是分组 <code>{t.groupKey}</code> 的代表，结论由代码挂到组上，组员逐人核对
            </>
          )}
          {t.groupKey === "NONE" && <> · 代码没看出断点：单独排查这一个人，结论只用于他自己</>}
          {t.servedTickets !== undefined && t.servedTickets > 1 && <> · 这次排查服务了 {t.servedTickets} 张工单</>}
        </div>
      )}
      {t.userReply && (
        <div className="ticket-reply">
          <span className="muted">{t.userReply.state === "PROCESSING" ? "用户现在看到：" : t.userReply.state === "MANUAL" ? "已转人工，用户现在看到：" : "回给用户的答复："}</span>
          {t.userReply.reply}
          {t.userReply.citations?.length ? <div className="muted">依据：活动规则 {t.userReply.citations.map((c) => c.title).join("；")}</div> : null}
        </div>
      )}
    </section>
  );
}

function EvidenceChip({ id, byId, onOpen }: { id: string; byId: Map<string, Evidence>; onOpen: (e: Evidence) => void }) {
  const e = byId.get(id);
  return (
    <button className={`chip ${e ? `lv${e.level}` : ""}`} disabled={!e} onClick={() => e && onOpen(e)} title={e?.summary}>
      {e ? `L${e.level} ` : ""}
      {id.slice(0, 10)}
    </button>
  );
}

function Step({ s, byId, onOpen }: { s: StepView; byId: Map<string, Evidence>; onOpen: (e: Evidence) => void }) {
  return (
    <li className="step">
      <div className="step-title">
        {s.title}
        {s.round !== undefined && s.round > 0 ? <span className="muted"> · 第 {s.round} 轮</span> : null}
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
              {t.evidenceIds.length > 0 && (
                <div className="chips">
                  {t.evidenceIds.map((id) => (
                    <EvidenceChip key={id} id={id} byId={byId} onOpen={onOpen} />
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Report({ report, byId, onOpen, runId, realBase }: { report: RcaReport; byId: Map<string, Evidence>; onOpen: (e: Evidence) => void; runId: string; realBase: boolean }) {
  return (
    <div className="report">
      <div className="verdict-row">
        <span className={`verdict ${report.verdict}`}>{VERDICT_LABEL[report.verdict] ?? report.verdict}</span>
        <span className={`conf ${report.confidence}`}>置信度 {report.confidence === "high" ? "高" : report.confidence === "medium" ? "中" : "低"}</span>
      </div>
      {report.rootCause && (
        <div className="root">
          <div className="root-head">
            {report.rootCause.stage} · <code>{report.rootCause.code}</code>
          </div>
          <p>{report.rootCause.summary}</p>
        </div>
      )}
      {report.explanation && (
        <div className="root">
          <div className="root-head">客服口径（内部原因，不直接发给用户）</div>
          <p>{report.explanation}</p>
        </div>
      )}
      <h4>引用的证据</h4>
      <ul className="evidence">
        {report.evidence.map((c) => {
          const e = byId.get(c.evidenceId);
          return (
            <li key={c.evidenceId} onClick={() => e && onOpen(e)}>
              <span className={`lv lv${c.level}`}>L{c.level}</span>
              <span className="kind">{KIND_LABEL[kindOf(e)] ?? kindOf(e)}</span>
              <span>{c.summary}</span>
            </li>
          );
        })}
      </ul>
      {report.actions.length > 0 && (
        <>
          <h4>处置建议{realBase ? "" : "（仿真底座，仅建议）"}</h4>
          <ul className="actions">
            {report.actions.map((a) => (
              <li key={a.type}>
                <code>{a.type}</code> {a.description}
                {a.needsApproval && <span className="tag">需审批</span>}
              </li>
            ))}
          </ul>
          {realBase &&
            report.actions.map((a, i) => (a.needsApproval && a.payload && a.idempotencyKey ? <ApprovalCard key={`${a.type}-${i}`} runId={runId} index={i} action={a} /> : null))}
        </>
      )}
      {report.unknowns.length > 0 && (
        <>
          <h4>仍不确定</h4>
          <ul className="unknowns">
            {report.unknowns.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
        </>
      )}
      {realBase && <ConfirmCase runId={runId} />}
    </div>
  );
}

// 员工确认结案：确认过的报告进知识库，之后的排查能检索到（plan-phase2.md M14）
function ConfirmCase({ runId }: { runId: string }) {
  const [state, setState] = useState<CaseConfirmation | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    void api
      .confirmation(runId)
      .then(setState)
      .catch(() => setState({ confirmed: false }));
  }, [runId]);
  if (!state) return null;
  if (state.confirmed)
    return (
      <p className="muted confirm-case">
        已确认结案并收进知识库{state.chunkId ? `（段落 ${state.chunkId}）` : ""}
        {state.note ? `：${state.note}` : ""}
      </p>
    );
  return (
    <div className="confirm-case">
      <h4>确认结案</h4>
      <p className="muted">核对过结论无误后确认，这份报告会作为历史结案收进知识库，之后的排查可以检索到。</p>
      <div className="row">
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="备注（可选）：例如处置经过" />
        <button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setErr("");
            void api
              .confirmCase(runId, "staff", note)
              .then(() => api.confirmation(runId))
              .then(setState)
              .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
              .finally(() => setBusy(false));
          }}
        >
          确认结案
        </button>
      </div>
      {err && <p className="err">{err}</p>}
    </div>
  );
}
