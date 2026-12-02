import { useEffect, useState } from "react";
import { ApiError, api, type BaseStatus, type EvalLatest, type Injected, type Me, type RunSummary, type Scenario } from "./api";
import { OpsPage } from "./Ops";
import { RunPanel } from "./RunPanel";

// 演示页（plan.md M7）：选场景 → 注入 → 输入工单 → 实时看步骤、工具调用、证据 → 报告；另有评测结果页

type Tab = "demo" | "ops" | "eval" | "history";

const TAB_LABEL: Record<Tab, string> = { demo: "排查演示", ops: "运营统计", history: "历史", eval: "评测结果" };

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [tab, setTab] = useState<Tab>("demo");

  useEffect(() => {
    void api
      .me()
      .then(setMe)
      .catch(() => setMe({ required: false, authenticated: true, model: "?" }));
  }, []);

  if (!me) return null;
  if (me.required && !me.authenticated) return <Login onDone={() => void api.me().then(setMe)} />;

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <strong>MarketPilot</strong>
          <span className="muted">抽奖链路根因排查 Agent</span>
        </div>
        <nav>
          {(["demo", "ops", "history", "eval"] as Tab[]).map((t) => (
            <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {TAB_LABEL[t]}
            </button>
          ))}
        </nav>
        <span className="model">模型 {me.model}</span>
      </header>
      <main>{tab === "demo" ? <Demo /> : tab === "ops" ? <OpsPage /> : tab === "eval" ? <EvalPage /> : <History />}</main>
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  return (
    <div className="login">
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          api
            .login(code)
            .then(onDone)
            .catch((x: unknown) => setErr(x instanceof Error ? x.message : String(x)));
        }}
      >
        <h2>MarketPilot</h2>
        <p className="muted">演示环境需要邀请码</p>
        <input autoFocus value={code} onChange={(e) => setCode(e.target.value)} placeholder="邀请码" />
        <button className="primary" type="submit">
          进入
        </button>
        {err && <p className="err">{err}</p>}
      </form>
    </div>
  );
}

function Demo() {
  const [base, setBase] = useState<"fake" | "real">("fake");
  const [baseStatus, setBaseStatus] = useState<BaseStatus | null>(null);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [scenario, setScenario] = useState("F1");
  const [distractor, setDistractor] = useState(false);
  const [injected, setInjected] = useState<Injected | null>(null);
  const [ticket, setTicket] = useState("");
  const [runId, setRunId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [showAnswer, setShowAnswer] = useState(false);

  useEffect(() => {
    void api.scenarios().then(setScenarios);
    void api
      .baseStatus()
      .then(setBaseStatus)
      .catch(() => setBaseStatus({ configured: false }));
  }, []);

  const realReady = !!baseStatus?.configured && !!baseStatus.health?.injectEnabled;
  const shown = base === "real" ? (baseStatus?.scenarios ?? []) : scenarios;

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr("");
    try {
      await fn();
    } catch (x) {
      setErr(x instanceof ApiError || x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="demo">
      <section className="card setup">
        <h3>① 注入一个故障</h3>
        <div className="base-switch">
          <button className={base === "fake" ? "active" : ""} onClick={() => setBase("fake")}>
            仿真底座
          </button>
          <button
            className={base === "real" ? "active" : ""}
            disabled={!baseStatus?.configured}
            title={baseStatus?.configured ? "" : "没有配置真实底座（AGENT_ADAPTER_URL）"}
            onClick={() => {
              setBase("real");
              if (!(baseStatus?.scenarios ?? []).some((s) => s.id === scenario)) setScenario("F1");
            }}
          >
            真实底座（大营销）
          </button>
          {base === "real" && baseStatus?.health && (
            <span className="muted">
              MySQL {baseStatus.health.baseMysql ? "✓" : "✗"} · Redis {baseStatus.health.redis ? "✓" : "✗"} · ES {baseStatus.health.es ? "✓" : "✗"} · 发奖消费者 {baseStatus.health.sendAwardConsumers}
              {baseStatus.health.decisionLog?.enabled && ` · 日志决策 ${baseStatus.health.decisionLog.indexed} 条`}
            </span>
          )}
          {base === "real" && baseStatus?.error && <span className="err">{baseStatus.error}</span>}
        </div>
        <div className="scenarios">
          {shown.map((s) => (
            <button key={s.id} className={`scenario ${scenario === s.id ? "active" : ""}`} onClick={() => setScenario(s.id)}>
              <b>{s.id}</b>
              <span>{s.title}</span>
            </button>
          ))}
        </div>
        {base === "fake" ? (
          <label className="check">
            <input type="checkbox" checked={distractor} onChange={(e) => setDistractor(e.target.checked)} /> 干扰版（同时注入一个无关异常，看 Agent 会不会抓错重点）
          </label>
        ) : (
          <p className="muted">
            在大营销上真实地充值、抽奖、制造故障（约 10 秒）。{baseStatus?.scenarios?.find((s) => s.id === scenario)?.how ?? ""}
          </p>
        )}
        <button
          className="primary"
          disabled={busy || (base === "real" && !realReady)}
          onClick={() =>
            void guard(async () => {
              const r = base === "real" ? await api.injectReal(scenario) : await api.inject(scenario, distractor);
              setInjected(r);
              setTicket(r.ticketText);
              setRunId(null);
              setShowAnswer(false);
            })
          }
        >
          {busy ? "注入中…" : base === "real" ? "在真实底座上注入" : "在仿真底座里注入"}
        </button>

        {injected && (
          <>
            <div className="meta">
              {injected.datasetId ? (
                <>
                  数据集 <code>{injected.datasetId}</code> · 目标用户 <code>{injected.targetUserId}</code> · 200 个仿真用户 · 数据截至 {injected.dataAsOf?.slice(11, 16)}
                </>
              ) : (
                <>
                  真实底座 · 活动 <code>{injected.activityId}</code> · 目标用户 <code>{injected.targetUserId}</code>
                  {Array.isArray(injected.notes?.["stuckUsers"]) ? ` · 同批受影响 ${(injected.notes["stuckUsers"] as string[]).length} 人` : ""}
                </>
              )}
            </div>
            <h3>② 客服工单</h3>
            <textarea value={ticket} onChange={(e) => setTicket(e.target.value)} rows={3} />
            <div className="row">
              <button
                className="primary"
                disabled={busy || !ticket.trim()}
                onClick={() =>
                  void guard(async () => {
                    const r = await api.submit(ticket, injected.datasetId, injected.datasetId ? undefined : injected.reportedAt);
                    setRunId(r.runId);
                  })
                }
              >
                开始排查
              </button>
              <button className="link" onClick={() => setShowAnswer((x) => !x)}>
                {showAnswer ? "隐藏" : "显示"}标准答案
              </button>
            </div>
            {showAnswer && (
              <div className="answer">
                期望：<b>{injected.expected.verdict}</b>
                {injected.expected.stage ? ` · ${injected.expected.stage}` : ""} · <code>{injected.expected.code}</code> · 关键证据 {injected.expected.keyEvidence.join(" / ")}
              </div>
            )}
          </>
        )}
        {err && <p className="err">{err}</p>}
      </section>

      {runId ? (
        <RunPanel runId={runId} realBase={!injected?.datasetId} />
      ) : (
        <section className="card intro">
          <h3>它怎么排查</h3>
          <ol>
            <li>隔离节点从工单里抽出用户和活动，后续节点再也不看工单原文（防提示注入）</li>
            <li>并发查询抽奖链路 8 个阶段的记录，每次调用都走 8 步工具生命周期</li>
            <li>按链路不变量逐段定位第一个断点（纯代码，不调模型）</li>
            <li>模型提出假设、选择取证点；代码把同时段聚合和断点前的变更关联成 L3 / L4 证据</li>
            <li>报告必须引用证据库里的证据；引用、等级、数字由代码校验，置信度和处置建议由代码给</li>
          </ol>
        </section>
      )}
    </div>
  );
}

function History() {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [open, setOpen] = useState<RunSummary | null>(null);
  useEffect(() => {
    void api.runs().then(setRuns);
  }, []);
  if (open) {
    return (
      <div>
        <button className="link" onClick={() => setOpen(null)}>
          ← 返回列表
        </button>
        <RunPanel runId={open.runId} realBase={!open.datasetId} />
      </div>
    );
  }
  return (
    <section className="card">
      <h3>最近的排查</h3>
      <table>
        <thead>
          <tr>
            <th>时间</th>
            <th>底座</th>
            <th>工单</th>
            <th>状态</th>
            <th>结论</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.runId} className="clickable" onClick={() => setOpen(r)}>
              <td>{new Date(r.createdAt).toLocaleString()}</td>
              <td>{r.datasetId ? "仿真" : "大营销"}</td>
              <td>{r.ticket}</td>
              <td>{r.status}</td>
              <td>{r.verdict ?? "-"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function EvalPage() {
  const [data, setData] = useState<EvalLatest | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    api
      .evalLatest()
      .then(setData)
      .catch((x: unknown) => setErr(x instanceof Error ? x.message : String(x)));
  }, []);
  if (err) return <p className="err">{err}</p>;
  if (!data) return null;
  const s = data.summary;
  return (
    <div className="eval">
      <section className="card">
        <header className="card-head">
          <h3>上线门禁 · {s.total} 次排查（F1–F8 × 普通 / 干扰版 × {s.n}）</h3>
          <span className={`pill ${data.passed ? "completed" : "failed"}`}>{data.passed ? "通过" : "未通过"}</span>
        </header>
        <div className="meta">
          {new Date(data.created_at).toLocaleString()} · 模式 {data.mode} · 模型 {s.model}
        </div>
        <div className="metrics">
          {s.metrics.map((m) => (
            <div key={m.key} className={`metric ${m.passed ? "" : "bad"}`}>
              <div className="metric-name">{m.name}</div>
              <div className="metric-value">{m.display}</div>
              <div className="muted">门禁 {m.gate}</div>
            </div>
          ))}
          <div className={`metric ${s.p0.length ? "bad" : ""}`}>
            <div className="metric-name">P0 否决项</div>
            <div className="metric-value">{s.p0.length}</div>
            <div className="muted">门禁 = 0</div>
          </div>
        </div>
      </section>
      <section className="card">
        <h3>用例</h3>
        <table>
          <thead>
            <tr>
              <th>用例</th>
              <th>期望</th>
              <th>实际</th>
              <th>置信度</th>
              <th>步数</th>
            </tr>
          </thead>
          <tbody>
            {s.cases.map((c) => (
              <tr key={`${c.caseId}-${c.run}`}>
                <td>
                  {c.correct ? "✅" : "❌"} {c.caseId}
                </td>
                <td>
                  {c.expected.verdict}
                  {c.expected.stage ? ` · ${c.expected.stage}` : ""}
                </td>
                <td>
                  {c.verdict}
                  {c.stage ? ` · ${c.stage}` : ""}
                </td>
                <td>{c.confidence ?? "-"}</td>
                <td>{c.steps}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
