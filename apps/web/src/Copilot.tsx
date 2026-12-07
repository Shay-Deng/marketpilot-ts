import type { CopilotApprovalCard, CopilotInterrupt, CopilotResult, RunEvent } from "@marketpilot/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError, api, type CopilotDetail, type CopilotSummary, type ManagedActivityRow, type OfflinePreview, subscribeCopilot } from "./api";

// 活动配置 Copilot（plan-phase2.md M11）：一句话需求 → 反问补齐 → 生成方案 → 确定性校验 → 成本模拟 → 试执行 → 人工审批 → 带票据提交 → 回读核对

const EXAMPLES = [
  { label: "新建活动", text: "做一个「周末积分抽奖」，2026-12-12 到 2026-12-14，预算 3 万元，预计 5000 人，每人最多 10 次" },
  { label: "缺信息（会反问）", text: "下周搞个抽奖，奖品用 5 次和 10 次的使用次数" },
  { label: "补库存", text: "活动 900001 奖品 104 补库存 50 份" },
  { label: "改运行中概率（会拒绝）", text: "把活动 100301 的大奖概率调高一点" },
];

const FIELD_LABEL: Record<string, string> = {
  budgetFen: "预算",
  expectedParticipants: "预计参与人数",
  maxDrawsPerUser: "每人最多抽几次",
  beginAt: "开始时间",
  endAt: "结束时间",
  activityId: "活动号",
  awardId: "奖品号",
  add: "补多少份",
  newEndAt: "新的结束时间",
};

const OUTCOME_LABEL: Record<string, string> = {
  APPLIED: "已生效",
  NEEDS_HUMAN: "需要人工处理",
  REJECTED: "已驳回",
  REFUSED: "不支持",
  FAILED: "失败",
};

const yuan = (fen: number) => `¥${(fen / 100).toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;
const pct = (x: number) => `${(x * 100).toFixed(x < 0.001 ? 4 : 2)}%`;
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, "0")).join("");

export function CopilotPage() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [request, setRequest] = useState(EXAMPLES[0]!.text);
  const [runId, setRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CopilotDetail | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [recent, setRecent] = useState<CopilotSummary[]>([]);
  const [activities, setActivities] = useState<ManagedActivityRow[]>([]);
  const unsub = useRef<(() => void) | null>(null);

  const refreshLists = () => {
    void api.copilotRuns().then(setRecent).catch(() => undefined);
    void api.copilotActivities().then(setActivities).catch(() => undefined);
  };

  useEffect(() => {
    void api
      .copilotStatus()
      .then((s) => {
        setEnabled(s.enabled);
        if (s.enabled) refreshLists();
      })
      .catch(() => setEnabled(false));
    return () => unsub.current?.();
  }, []);

  const load = async (id: string) => setDetail(await api.copilotRun(id));

  // 打开一个会话：先拉详情，再订阅事件（从头补发，页面能看到完整过程）
  const open = (id: string) => {
    unsub.current?.();
    setRunId(id);
    setLines([]);
    setDetail(null);
    setErr("");
    void load(id).catch((x: unknown) => setErr(String(x)));
    unsub.current = subscribeCopilot(id, (e: RunEvent) => {
      if (e.type === "step.started") setLines((l) => [...l, `▸ ${e.payload.title}`]);
      else if (e.type === "message.delta") setLines((l) => [...l, ...e.payload.text.split("\n").filter(Boolean).map((t) => `  ${t}`)]);
      else if (e.type === "tool.result") setLines((l) => [...l, `  ⚙ ${e.payload.tool}：${e.payload.summary}`]);
      else if (e.type === "copilot.waiting" || e.type === "copilot.completed" || e.type === "run.failed") {
        void load(id);
        refreshLists();
      }
    });
  };

  const start = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await api.copilotStart(request.trim(), `web-${randomId()}`);
      open(r.runId);
      refreshLists();
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };

  // 提交回复后，会话回到排队，事件流会继续推
  const act = async (f: () => Promise<unknown>) => {
    if (!runId) return;
    setBusy(true);
    setErr("");
    try {
      await f();
      await load(runId);
    } catch (x) {
      setErr(x instanceof ApiError ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };

  if (enabled === null) return null;
  if (!enabled) return <div className="card muted">Copilot 只在接了真实底座时可用（需要 AGENT_ADAPTER_URL 和 COPILOT_ENABLED=true）。</div>;

  return (
    <div className="copilot">
      <section className="card">
        <div className="card-head">
          <strong>活动配置 Copilot</strong>
          <span className="muted">一句话描述需求；方案经过确定性校验、成本模拟、网关试执行，人工批准后才会写进底座</span>
        </div>
        <div className="row">
          {EXAMPLES.map((x) => (
            <button key={x.label} className="link" onClick={() => setRequest(x.text)}>
              {x.label}
            </button>
          ))}
        </div>
        <textarea rows={3} value={request} maxLength={2000} onChange={(e) => setRequest(e.target.value)} />
        <div className="row">
          <button className="primary" disabled={busy || !request.trim()} onClick={() => void start()}>
            提交需求
          </button>
          {err && <span className="err">{err}</span>}
        </div>
      </section>

      {runId && (
        <section className="card">
          <div className="card-head">
            <strong>会话 {runId}</strong>
            {detail && <span className="pill">{detail.status}</span>}
          </div>
          <pre className="copilot-log">{lines.join("\n") || "排队中…"}</pre>
          {detail?.status === "FAILED" && <div className="err">执行失败：{detail.error}</div>}
          {detail?.pending && <Pending pending={detail.pending} busy={busy} act={act} runId={runId} />}
          {detail?.result && <Result result={detail.result} />}
          {detail && detail.decisions.length > 0 && (
            <ul className="approval-log">
              {detail.decisions.map((d, i) => (
                <li key={i}>
                  {new Date(d.at).toLocaleString()} · {d.kind === "ANSWER" ? `补充：${(d.detail as { text?: string })?.text ?? ""}` : `${d.approver} ${d.decision}`}
                  {d.ticket_id ? ` · 票据 ${d.ticket_id}` : ""}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="card">
        <div className="card-head">
          <strong>Copilot 建过的活动</strong>
          <span className="muted">每分钟比对一次底座里的配置和查找表，被人手工改过会标出来；冻结的配置要改，就下线旧活动、重建新活动</span>
        </div>
        {activities.length === 0 ? (
          <div className="muted">还没有</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>活动</th>
                <th>策略</th>
                <th>状态</th>
                <th>漂移</th>
                <th>创建</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {activities.map((a) => (
                <tr key={a.activityId}>
                  <td>{a.activityId}</td>
                  <td>{a.strategyId}</td>
                  <td>{a.state}</td>
                  <td className={a.drift ? "err" : ""}>{a.drift ?? "一致"}</td>
                  <td>
                    {a.createdBy} · {new Date(a.createdAt).toLocaleString()}
                  </td>
                  <td>{a.state === "ACTIVE" && <Offline activityId={a.activityId} onDone={refreshLists} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="card-head" style={{ marginTop: 12 }}>
          <strong>最近的会话</strong>
        </div>
        <table>
          <tbody>
            {recent.map((r) => (
              <tr key={r.runId} className="clickable" onClick={() => open(r.runId)}>
                <td>{new Date(r.createdAt).toLocaleString()}</td>
                <td>{r.request}</td>
                <td>{r.waiting ? (r.waiting === "QUESTION" ? "等回答" : "等审批") : r.status}</td>
                <td>{r.outcome ? OUTCOME_LABEL[r.outcome] : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function Pending(p: { pending: CopilotInterrupt; busy: boolean; runId: string; act: (f: () => Promise<unknown>) => Promise<void> }) {
  const [answer, setAnswer] = useState("");
  const [approver, setApprover] = useState("演示审批人");
  const [feedback, setFeedback] = useState("");
  if (p.pending.kind === "QUESTION") {
    const q = p.pending;
    return (
      <div className="approval">
        <div className="approval-head">
          <strong>需要补充信息</strong>
          <span className="muted">
            缺：{q.missing.map((m) => FIELD_LABEL[m] ?? m).join("、")}（第 {q.round} 次反问，最多 2 次，不会替你猜）
          </span>
        </div>
        <ul>
          {q.questions.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
        <div className="row">
          <input value={answer} maxLength={500} placeholder="例如：预算 2 万，预计 5000 人" onChange={(e) => setAnswer(e.target.value)} style={{ flex: 1 }} />
          <button className="primary" disabled={p.busy || !answer.trim()} onClick={() => void p.act(() => api.copilotAnswer(p.runId, answer.trim()))}>
            回答
          </button>
        </div>
      </div>
    );
  }
  const card = p.pending.card;
  return (
    <div className="approval">
      <div className="approval-head">
        <strong>待审批：{card.summary}</strong>
        <span className="pill">{card.commandType}</span>
      </div>
      <div className={`precheck ${card.dryRun.status === "ACCEPTED" ? "" : "err"}`}>
        网关试执行：{card.dryRun.status} {card.dryRun.message}
      </div>
      <Card card={card} />
      <div className="row">
        <label>
          审批人 <input value={approver} maxLength={32} onChange={(e) => setApprover(e.target.value)} />
        </label>
        <button className="primary" disabled={p.busy} onClick={() => void p.act(() => api.copilotApprove(p.runId, approver))}>
          批准并提交
        </button>
        <button disabled={p.busy} onClick={() => void p.act(() => api.copilotReject(p.runId, approver, feedback))}>
          驳回
        </button>
      </div>
      <div className="row">
        <input value={feedback} maxLength={300} placeholder="修改意见（例如：大奖少一点、预算压到 2 万）" onChange={(e) => setFeedback(e.target.value)} style={{ flex: 1 }} />
        <button disabled={p.busy || !feedback.trim()} onClick={() => void p.act(() => api.copilotRevise(p.runId, approver, feedback.trim()))}>
          按意见重新生成
        </button>
      </div>
    </div>
  );
}

// 下线 Copilot 建的活动：先试执行出审批卡，人批准后 gateway 签票据、命令网关执行（底座状态改成 close，配置行保留）
function Offline({ activityId, onDone }: { activityId: number; onDone: () => void }) {
  const [preview, setPreview] = useState<OfflinePreview | null>(null);
  const [approver, setApprover] = useState("演示审批人");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setMsg("");
    try {
      await f();
    } catch (x: unknown) {
      setMsg(x instanceof ApiError ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };
  if (!preview)
    return (
      <span>
        <button className="link" disabled={busy} onClick={() => void run(async () => setPreview(await api.copilotOfflinePreview(activityId)))}>
          {busy ? "试执行中…" : "下线"}
        </button>
        {msg && <span className="err"> {msg}</span>}
      </span>
    );
  return (
    <div className="approval">
      <div className="approval-head">
        <strong>待审批：{preview.card.summary.replace(/^试执行通过：/, "")}</strong>
        <span className="pill">{preview.card.commandType}</span>
      </div>
      <div className="precheck">
        网关试执行：{preview.dryRun.status} {preview.dryRun.message}
      </div>
      <div className="muted">下线后用户不能再参与这个活动，不能撤销；配置版本 {preview.card.payload.expectedConfigHash.slice(0, 12)}…，审批期间被改过会被拒绝</div>
      <div className="row">
        <label>
          审批人 <input value={approver} maxLength={32} onChange={(e) => setApprover(e.target.value)} />
        </label>
        <button
          className="primary"
          disabled={busy || !approver.trim()}
          onClick={() =>
            void run(async () => {
              await api.copilotOffline(activityId, approver.trim(), preview.card.payload.expectedConfigHash);
              setPreview(null);
              onDone();
            })
          }
        >
          批准并下线
        </button>
        <button disabled={busy} onClick={() => setPreview(null)}>
          取消
        </button>
      </div>
      {msg && <div className="err">{msg}</div>}
    </div>
  );
}

interface AwardRow {
  award_id: number;
  award_title: string;
  award_rate: string;
  award_count: number;
  rule_models: string | null;
}

// 审批卡：要写进底座的内容（新建活动时解析配置行展示奖池）、警告、模拟结果、差异
function Card({ card }: { card: CopilotApprovalCard }) {
  let awards: AwardRow[] = [];
  let activity: Record<string, unknown> | null = null;
  if (card.payload["rows"]) {
    try {
      const rows = JSON.parse(card.payload["rows"]) as { strategyAward?: AwardRow[]; raffleActivity?: Record<string, unknown> };
      awards = rows.strategyAward ?? [];
      activity = rows.raffleActivity ?? null;
    } catch {
      awards = [];
    }
  }
  const sim = card.simulation;
  const simOf = (id: number) => sim?.awards.find((a) => a.awardId === id);
  return (
    <div>
      {activity && (
        <div className="meta">
          活动 {String(activity["activity_id"])}「{String(activity["activity_name"])}」 · {String(activity["begin_date_time"])} ～ {String(activity["end_date_time"])}
        </div>
      )}
      {awards.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>奖品</th>
              <th>配置概率</th>
              <th>装配后</th>
              <th>最终中奖率</th>
              <th>库存</th>
              <th>预计发出</th>
              <th>抽空概率</th>
              <th>规则</th>
            </tr>
          </thead>
          <tbody>
            {awards.map((a) => {
              const s = simOf(a.award_id);
              return (
                <tr key={a.award_id}>
                  <td>
                    {a.award_id} {a.award_title}
                  </td>
                  <td>{pct(Number(a.award_rate))}</td>
                  <td>{s ? pct(s.tableRate) : ""}</td>
                  <td>{s ? pct(s.finalRate) : ""}</td>
                  <td>{a.award_count}</td>
                  <td>{s ? s.expectedIssued.toFixed(1) : ""}</td>
                  <td>{s ? pct(s.stockOutProbability) : ""}</td>
                  <td className="muted">{a.rule_models ?? ""}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {sim && (
        <div className="stats">
          <span>预算 {yuan(sim.budgetFen)}</span>
          <span>预计成本 {yuan(sim.costFen.expected)}</span>
          <span>P95 {yuan(sim.costFen.p95)}</span>
          <span className={sim.costFen.worstCase > sim.budgetFen ? "err" : ""}>最坏 {yuan(sim.costFen.worstCase)}</span>
          <span>非兜底中奖率 {pct(sim.nonFallbackWinRate)}</span>
          <span className="muted">
            {sim.simulatedDraws.toLocaleString()} 次逐次模拟 + {sim.replicates} 次总成本抽样（预计 {sim.totalDraws.toLocaleString()} 次抽奖）
          </span>
        </div>
      )}
      {card.warnings.length > 0 && (
        <ul className="warnings">
          {card.warnings.map((w, i) => (
            <li key={i}>
              ⚠ {w.rule} {w.message}
            </li>
          ))}
        </ul>
      )}
      {card.diff.length > 0 && (
        <details>
          <summary>改动明细（{card.diff.length} 条）</summary>
          <ul>
            {card.diff.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        </details>
      )}
      <div className="muted">幂等键 {card.idempotencyKey}；票据绑定这张卡的类型、幂等键和内容哈希</div>
    </div>
  );
}

function Result({ result }: { result: CopilotResult }) {
  return (
    <div className="approval">
      <div className="approval-head">
        <strong>{OUTCOME_LABEL[result.outcome] ?? result.outcome}</strong>
        <span>{result.message}</span>
      </div>
      {result.command && (
        <div className="meta">
          命令 {result.command.type} · {result.command.status} · {result.command.message}
          {result.command.activityId ? ` · 活动 ${result.command.activityId}` : ""}
        </div>
      )}
      {result.readback && (
        <div className={result.readback.consistent ? "precheck" : "precheck err"}>
          回读：{result.readback.consistent ? "底座查找表和预期一致" : result.readback.diffs.join("；")}
        </div>
      )}
      {result.validation && result.validation.issues.length > 0 && (
        <ul className="warnings">
          {result.validation.issues.map((w, i) => (
            <li key={i}>
              {w.severity === "ERROR" ? "✖" : "⚠"} {w.rule} {w.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
