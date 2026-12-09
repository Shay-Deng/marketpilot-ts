import { useEffect, useState } from "react";
import {
  ApiError,
  api,
  type BaseStatus,
  type EvalLatest,
  type Injected,
  type Me,
  type RunSummary,
  type Scenario,
} from "./api";
import { CopilotPage } from "./Copilot";
import { DegradeBanner, useDegrade } from "./Degrade";
import { OpsPage } from "./Ops";
import { KnowledgePage } from "./Knowledge";
import { TicketsPage } from "./Tickets";
import { RunPanel } from "./RunPanel";

// 演示页（plan.md M7）：选场景 → 注入 → 输入工单 → 实时看步骤、工具调用、证据 → 报告；另有评测结果页

type Tab = "demo" | "tickets" | "copilot" | "kb" | "ops" | "eval" | "history";

const TAB_LABEL: Record<Tab, string> = {
  demo: "排查演示",
  tickets: "工单",
  copilot: "活动配置",
  kb: "知识库",
  ops: "运营统计",
  history: "排查记录",
  eval: "评测结果",
};

// 页头副标题：说明这一页给谁用、做什么
const TAB_DESC: Record<Tab, string> = {
  demo: "注入故障 → 客服工单 → Agent 取证排查 → 引用证据的报告与补发审批",
  tickets: "入口分诊 → 同类工单归并成 incident → 按底座记录分组、每组一个代表排查 → 逐人核对、按人补发；计数和突发全由代码算",
  copilot: "一句话描述需求，方案经校验、模拟、试执行，人工批准后写进底座",
  kb: "活动规则、代码摘要、历史案例：三路召回 + RRF 融合 + 精排",
  ops: "按活动、用户、时间窗口统计底座的抽奖结果（ES）；一键降级（5 分钟自动恢复）",
  history: "每次排查的过程回放：工单原文、取证步骤、证据、结论；工单页可以直接跳到答复它的那一次",
  eval: "上线门禁：准确率、引用、P0 否决项",
};

// 侧栏分组
const NAV_GROUPS: { label: string; tabs: Tab[] }[] = [
  { label: "排查", tabs: ["demo", "tickets"] },
  { label: "运营", tabs: ["copilot", "kb", "ops"] },
  { label: "记录", tabs: ["history", "eval"] },
];

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [tab, setTab] = useState<Tab>("demo");
  // 从工单页跳到排查记录：直接打开答复它的那次排查
  const [openRun, setOpenRun] = useState<string | null>(null);
  // 一键降级的状态：只有客服 / 运营能看到（普通用户进不了排查台，也不轮询）
  const degrade = useDegrade(!!me && !(me.required && !me.authenticated) && me.role !== "user");

  useEffect(() => {
    void api
      .me()
      .then(setMe)
      .catch(() => setMe({ required: false, authenticated: true, model: "?" }));
  }, []);

  if (!me) return null;
  if (me.required && !me.authenticated)
    return <Login onDone={() => void api.me().then(setMe)} />;
  // 普通邀请码只能用底座抽奖页：排查过程、证据、审批是客服 / 运营的权限
  if (me.role === "user")
    return <StaffGate me={me} onDone={() => void api.me().then(setMe)} />;

  return (
    <div className={`app${degrade.available && degrade.status?.degraded ? " degraded" : ""}`}>
      <header className="top">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-text">
            <strong>MarketPilot</strong>
            <span className="muted">抽奖链路根因排查 Agent</span>
          </span>
        </div>
        <nav>
          {NAV_GROUPS.map((g) => (
            <div key={g.label} className="nav-group">
              <div className="nav-label">{g.label}</div>
              {g.tabs.map((t) => (
                <button
                  key={t}
                  className={tab === t ? "active" : ""}
                  onClick={() => {
                    setTab(t);
                    setOpenRun(null);
                  }}
                >
                  {TAB_LABEL[t]}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <span className="showcase">
          {me.showcase?.raffle && <span className="nav-label">底座</span>}
          {me.showcase?.raffle && (
            <a href={me.showcase.raffle} target="_blank" rel="noopener">
              底座抽奖页
            </a>
          )}
          {me.showcase?.grafana && (
            <a href={me.showcase.grafana} target="_blank" rel="noopener">
              底座监控
            </a>
          )}
          {me.showcase?.raffle && (
            <a href={`${me.showcase.raffle}/about.html`} target="_blank" rel="noopener" title="业务流程、压测报告、Agent 怎么排查">
              项目说明
            </a>
          )}
        </span>
        <span className="model">
          <span className="live-dot" aria-hidden="true" />
          模型 {me.model}
        </span>
      </header>
      <main>
        <DegradeBanner d={degrade} />
        <div className="page-head">
          <h1>{TAB_LABEL[tab]}</h1>
          <span className="muted">{TAB_DESC[tab]}</span>
        </div>
        {tab === "demo" ? (
          <Demo />
        ) : tab === "copilot" ? (
          <CopilotPage />
        ) : tab === "tickets" ? (
          <TicketsPage
            onOpenRun={(id) => {
              setOpenRun(id);
              setTab("history");
            }}
          />
        ) : tab === "kb" ? (
          <KnowledgePage />
        ) : tab === "ops" ? (
          <OpsPage degrade={degrade} />
        ) : tab === "eval" ? (
          <EvalPage />
        ) : (
          <History key={openRun ?? ""} initialRunId={openRun} />
        )}
      </main>
    </div>
  );
}

function StaffGate({ me, onDone }: { me: Me; onDone: () => void }) {
  return (
    <div className="login">
      <div className="card">
        <h2>Agent 排查台</h2>
        <p>
          这里是客服 / 运营用的排查台：能看到 Agent
          的排查过程、引用的证据，并审批补发。你现在是普通用户权限。
        </p>
        {me.showcase?.raffle && (
          <p>
            <a className="primary-link" href={me.showcase.raffle}>
              去底座抽奖页 →
            </a>
            <span className="muted">
              （抽奖、对结果有疑问就提交反馈，客服核查后答复你）
            </span>
          </p>
        )}
        {me.showcase?.raffle && (
          <p>
            <a href={`${me.showcase.raffle}/about.html`}>项目说明</a>
            <span className="muted">（业务流程、压测报告、Agent 怎么排查）</span>
          </p>
        )}
        <Login
          onDone={onDone}
          embedded
          title="员工登录"
          hint="输入员工码进入排查台"
          placeholder="员工码"
        />
      </div>
    </div>
  );
}

function Login({
  onDone,
  embedded,
  title = "MarketPilot",
  hint = "演示环境需要邀请码",
  placeholder = "邀请码",
}: {
  onDone: () => void;
  embedded?: boolean;
  title?: string;
  hint?: string;
  placeholder?: string;
}) {
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  const form = (
    <form
      className={embedded ? "" : "card"}
      onSubmit={(e) => {
        e.preventDefault();
        api
          .login(code)
          .then(onDone)
          .catch((x: unknown) =>
            setErr(x instanceof Error ? x.message : String(x)),
          );
      }}
    >
      {embedded ? <h3>{title}</h3> : <h2>{title}</h2>}
      <p className="muted">{hint}</p>
      <input
        autoFocus
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder={placeholder}
      />
      <button className="primary" type="submit">
        进入
      </button>
      {err && <p className="err">{err}</p>}
    </form>
  );
  return embedded ? form : <div className="login">{form}</div>;
}

// 底座抽奖页（raffle 子站点）的「让 Agent 排查」链接：?ticket=…&user=…&activity=…，直接作为真实底座的工单
function ticketFromRaffle(): Injected | null {
  const q = new URLSearchParams(window.location.search);
  const ticketText = q.get("ticket")?.slice(0, 2000);
  if (!ticketText) return null;
  return {
    base: "big-market",
    scenario: "RAFFLE",
    title: "来自抽奖页",
    seed: 0,
    targetUserId: q.get("user") ?? "?",
    activityId: q.get("activity") ?? "?",
    ticketText,
    reportedAt: new Date().toISOString(),
    expected: null,
  };
}

function Demo() {
  const [fromRaffle] = useState(ticketFromRaffle);
  const [baseStatus, setBaseStatus] = useState<BaseStatus | null>(null);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [scenario, setScenario] = useState("F1");
  const [distractor, setDistractor] = useState(false);
  const [injected, setInjected] = useState<Injected | null>(fromRaffle);
  const [ticket, setTicket] = useState(fromRaffle?.ticketText ?? "");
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

  // 配了大营销就只用大营销；仿真底座只留给评测、CI 和没有底座的本地开发，演示页不让选（免得面试官分不清"仿真"和"真实"）
  const base: "fake" | "real" | null =
    baseStatus === null ? null : baseStatus.configured ? "real" : "fake";
  const realReady =
    !!baseStatus?.configured && !!baseStatus.health?.injectEnabled;
  const shown =
    base === "real"
      ? (baseStatus?.scenarios ?? [])
      : base === "fake"
        ? scenarios
        : [];

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr("");
    try {
      await fn();
    } catch (x) {
      setErr(
        x instanceof ApiError || x instanceof Error ? x.message : String(x),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="demo">
      <section className="card setup">
        <h3>① 注入一个故障</h3>
        <div className="base-switch">
          {base === "real" && (
            <span className="muted">
              底座 · MySQL {baseStatus?.health?.baseMysql ? "✓" : "✗"} · Redis{" "}
              {baseStatus?.health?.redis ? "✓" : "✗"} · ES{" "}
              {baseStatus?.health?.es ? "✓" : "✗"} · 发奖消费者{" "}
              {baseStatus?.health?.sendAwardConsumers ?? "-"}
              {baseStatus?.health?.decisionLog?.enabled &&
                ` · 日志决策 ${baseStatus.health.decisionLog.indexed} 条`}
            </span>
          )}
          {base === "fake" && (
            <span className="muted">
              本地开发模式：没有配置真实底座（AGENT_ADAPTER_URL），用仿真数据
            </span>
          )}
          {baseStatus?.error && <span className="err">{baseStatus.error}</span>}
        </div>
        <div className="scenarios">
          {shown.map((s) => (
            <button
              key={s.id}
              className={`scenario ${scenario === s.id ? "active" : ""}`}
              onClick={() => setScenario(s.id)}
            >
              <b>{s.id}</b>
              <span>{s.title}</span>
            </button>
          ))}
        </div>
        {base === "fake" ? (
          <label className="check">
            <input
              type="checkbox"
              checked={distractor}
              onChange={(e) => setDistractor(e.target.checked)}
            />{" "}
            干扰版（同时注入一个无关异常，看 Agent 会不会抓错重点）
          </label>
        ) : (
          <p className="muted">
            在底座上真实地充值、抽奖、制造故障（约 10～30 秒）。
            {baseStatus?.scenarios?.find((s) => s.id === scenario)?.how ?? ""}
          </p>
        )}
        <button
          className="primary"
          disabled={busy || base === null || (base === "real" && !realReady)}
          onClick={() =>
            void guard(async () => {
              const r =
                base === "real"
                  ? await api.injectReal(scenario)
                  : await api.inject(scenario, distractor);
              setInjected(r);
              setTicket(r.ticketText);
              setRunId(null);
              setShowAnswer(false);
            })
          }
        >
          {busy ? "注入中…" : "注入"}
        </button>

        {injected && (
          <>
            <div className="meta">
              {injected.datasetId ? (
                <>
                  数据集 <code>{injected.datasetId}</code> · 目标用户{" "}
                  <code>{injected.targetUserId}</code> · 200 个仿真用户 ·
                  数据截至 {injected.dataAsOf?.slice(11, 16)}
                </>
              ) : (
                <>
                  {injected.scenario === "RAFFLE"
                    ? "来自抽奖页"
                    : "真实底座"}{" "}
                  · 活动 <code>{injected.activityId}</code> · 目标用户{" "}
                  <code>{injected.targetUserId}</code>
                  {Array.isArray(injected.notes?.["stuckUsers"])
                    ? ` · 同批受影响 ${(injected.notes["stuckUsers"] as string[]).length} 人`
                    : ""}
                </>
              )}
            </div>
            <h3>② 客服工单</h3>
            <textarea
              value={ticket}
              onChange={(e) => setTicket(e.target.value)}
              rows={3}
            />
            <div className="row">
              <button
                className="primary"
                disabled={busy || !ticket.trim()}
                onClick={() =>
                  void guard(async () => {
                    const r = await api.submit(
                      ticket,
                      injected.datasetId,
                      injected.datasetId ? undefined : injected.reportedAt,
                    );
                    setRunId(r.runId);
                  })
                }
              >
                开始排查
              </button>
              {injected.expected && (
                <button
                  className="link"
                  onClick={() => setShowAnswer((x) => !x)}
                >
                  {showAnswer ? "隐藏" : "显示"}标准答案
                </button>
              )}
            </div>
            {showAnswer && injected.expected && (
              <div className="answer">
                期望：<b>{injected.expected.verdict}</b>
                {injected.expected.stage
                  ? ` · ${injected.expected.stage}`
                  : ""}{" "}
                · <code>{injected.expected.code}</code> · 关键证据{" "}
                {injected.expected.keyEvidence.join(" / ")}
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
            <li>
              隔离节点从工单里抽出用户和活动，后续节点再也不看工单原文（防提示注入）
            </li>
            <li>
              并发查询抽奖链路 8 个阶段的记录，每次调用都走 8 步工具生命周期
            </li>
            <li>按链路不变量逐段定位第一个断点（纯代码，不调模型）</li>
            <li>
              模型提出假设、选择取证点；代码把同时段聚合和断点前的变更关联成 L3
              / L4 证据
            </li>
            <li>
              报告必须引用证据库里的证据；引用、等级、数字由代码校验，置信度和处置建议由代码给
            </li>
          </ol>
        </section>
      )}
    </div>
  );
}

function History({ initialRunId }: { initialRunId: string | null }) {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  // 工单页跳过来的都是真实底座上的排查（工单不接仿真数据集）
  const [open, setOpen] = useState<Pick<RunSummary, "runId" | "datasetId"> | null>(initialRunId ? { runId: initialRunId, datasetId: null } : null);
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
            <th>来源</th>
            <th>工单</th>
            <th>状态</th>
            <th>结论</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.runId} className="clickable" onClick={() => setOpen(r)}>
              <td>{new Date(r.createdAt).toLocaleString()}</td>
              <td>
                {r.source === "feedback" ? (
                  <b>用户反馈</b>
                ) : r.datasetId ? (
                  "仿真演练"
                ) : (
                  "故障演练"
                )}
              </td>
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
      .catch((x: unknown) =>
        setErr(x instanceof Error ? x.message : String(x)),
      );
  }, []);
  if (err) return <p className="err">{err}</p>;
  if (!data) return null;
  const s = data.summary;
  return (
    <div className="eval">
      <section className="card">
        <header className="card-head">
          <h3>
            上线门禁 · {s.total} 次排查（F1–F8 × 普通 / 干扰版 × {s.n}）
          </h3>
          <span className={`pill ${data.passed ? "completed" : "failed"}`}>
            {data.passed ? "通过" : "未通过"}
          </span>
        </header>
        <div className="meta">
          {new Date(data.created_at).toLocaleString()} · 模式 {data.mode} · 模型{" "}
          {s.model}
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
