import { useEffect, useState } from "react";
import { ApiError, api, type EvalLatest, type Injected, type Me, type RunSummary, type Scenario } from "./api";
import { RunPanel } from "./RunPanel";

// 演示页（plan.md M7）：选场景 → 注入 → 输入工单 → 实时看步骤、工具调用、证据 → 报告；另有评测结果页

type Tab = "demo" | "eval" | "history";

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
          <span className="muted">抽奖链路根因排查 Agent · 只读演示</span>
        </div>
        <nav>
          {(["demo", "history", "eval"] as Tab[]).map((t) => (
            <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {t === "demo" ? "排查演示" : t === "history" ? "历史" : "评测结果"}
            </button>
          ))}
        </nav>
        <span className="model">模型 {me.model}</span>
      </header>
      <main>{tab === "demo" ? <Demo /> : tab === "eval" ? <EvalPage /> : <History />}</main>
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
  }, []);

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
        <div className="scenarios">
          {scenarios.map((s) => (
            <button key={s.id} className={`scenario ${scenario === s.id ? "active" : ""}`} onClick={() => setScenario(s.id)}>
              <b>{s.id}</b>
              <span>{s.title}</span>
            </button>
          ))}
        </div>
        <label className="check">
          <input type="checkbox" checked={distractor} onChange={(e) => setDistractor(e.target.checked)} /> 干扰版（同时注入一个无关异常，看 Agent 会不会抓错重点）
        </label>
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            void guard(async () => {
              const r = await api.inject(scenario, distractor);
              setInjected(r);
              setTicket(r.ticketText);
              setRunId(null);
              setShowAnswer(false);
            })
          }
        >
          在仿真底座里注入
        </button>

        {injected && (
          <>
            <div className="meta">
              数据集 <code>{injected.datasetId}</code> · 目标用户 <code>{injected.targetUserId}</code> · 200 个仿真用户 · 数据截至 {injected.dataAsOf.slice(11, 16)}
            </div>
            <h3>② 客服工单</h3>
            <textarea value={ticket} onChange={(e) => setTicket(e.target.value)} rows={3} />
            <div className="row">
              <button
                className="primary"
                disabled={busy || !ticket.trim()}
                onClick={() =>
                  void guard(async () => {
                    const r = await api.submit(ticket, injected.datasetId);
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
        <RunPanel runId={runId} />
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
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    void api.runs().then(setRuns);
  }, []);
  if (open) {
    return (
      <div>
        <button className="link" onClick={() => setOpen(null)}>
          ← 返回列表
        </button>
        <RunPanel runId={open} />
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
            <th>工单</th>
            <th>状态</th>
            <th>结论</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.runId} className="clickable" onClick={() => setOpen(r.runId)}>
              <td>{new Date(r.createdAt).toLocaleString()}</td>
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
