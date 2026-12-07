import { useEffect, useState } from "react";
import { api, type BurstDemoState, type Incident, type IncidentDetail, LABEL_NAMES, type ReissueCard, type TicketRow, type TriageLabel } from "./api";

// 工单页（design.md §工作流③ 工单分诊与归并）：它不是 Agent，是固定工作流
//   分诊：类别 + 规则 + 隔离抽取三路信号，代码按严重程度合并
//   归并：结果不对 / 系统报错按 (活动, 标签, 时间窗) 挂 incident；按底座记录的分组键分组，每组一个代表跑 RCA
//   组员由代码逐人核对，按人生成补发，每张卡最多 50 人；突发只决定告警和优先级
//   没有断点的不共用结论：逐人单独排查；转人工的进人工队列，客服直接回复或发起单独排查（design §无断点的工单与人工队列）

const fmt = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour12: false });
const name = (l: TriageLabel | null) => (l ? LABEL_NAMES[l] : "分诊中");
const STATUS: Record<string, string> = {
  NEW: "待分诊",
  TRIAGING: "分诊中",
  ROUTED: "已分流",
  ANSWERED: "已答复",
  FAILED: "失败",
  PENDING: "等分组",
  GROUPED: "等组结论",
  SOLO: "单独排查中",
  NEED_DRAW: "请用户指明哪次抽奖",
  VERIFY: "等核对",
  VERIFIED: "核对通过",
  CARDED: "在补发卡上",
  REISSUED: "已补发",
  REISSUE_FAILED: "补发失败",
  REJECTED: "审批未通过",
  MANUAL: "转人工",
};
const CONCLUSION: Record<string, string> = { REISSUE: "补发", FIX_FIRST: "先修复", NOT_FAULT: "不是故障", MANUAL: "转人工" };
const SOURCE: Record<string, string> = { RAFFLE: "抽奖页", CONSOLE: "客服代填", SIM: "仿真" };
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function TicketsPage({ onOpenRun }: { onOpenRun: (runId: string) => void }) {
  const [tickets, setTickets] = useState<TicketRow[]>([]);
  const [manual, setManual] = useState<TicketRow[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [burst, setBurst] = useState<BurstDemoState>({ state: "IDLE" });
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ userId: "", activityId: "100301", content: "", category: "AUTO" });

  const refresh = () => {
    Promise.all([api.tickets({ limit: "40" }), api.incidents(), api.burstDemo().catch(() => ({ state: "IDLE" }) as BurstDemoState), api.manualTickets()])
      .then(([t, i, b, m]) => {
        setTickets(t.tickets);
        setManual(m.tickets);
        setIncidents(i);
        setBurst(b);
      })
      .catch((e: unknown) => setMsg(err(e)));
    if (open)
      api
        .incident(open)
        .then(setDetail)
        .catch(() => undefined);
  };
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [open]);

  const act = (p: Promise<unknown>) => {
    setBusy(true);
    setMsg("");
    p.then(refresh)
      .catch((e: unknown) => setMsg(err(e)))
      .finally(() => setBusy(false));
  };

  const burstRunning = burst.state === "INJECTING" || burst.state === "FILING";

  return (
    <div className="kb tickets">
      <section className="card">
        <h3>工单分诊与归并</h3>
        <p className="muted">
          工单进来先分诊：客服选的类别、关键词规则、一次隔离抽取（和 RCA 共用），代码按「结果不对 &gt; 系统报错 &gt; 规则看不懂 &gt; 无关」取最严重的。
          结果不对挂到同一个 incident，按底座记录的「阶段 + 不变量 + 错误码」分组，每组一个代表跑 RCA，组员逐人核对后按人补发。计数和突发判定全部由代码算。
        </p>
        <div className="kb-form">
          <input placeholder="用户 ID" value={form.userId} onChange={(e) => setForm({ ...form, userId: e.target.value })} />
          <input placeholder="活动 ID" value={form.activityId} onChange={(e) => setForm({ ...form, activityId: e.target.value })} style={{ width: 90 }} />
          <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
            <option value="AUTO">类别：不选</option>
            <option value="RESULT">结果不对</option>
            <option value="RULES">规则看不懂</option>
          </select>
          <input className="grow" placeholder="工单内容，例如：十分钟前抽中的奖品还没到账" value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} />
          <button className="primary" disabled={busy || !form.userId || form.content.trim().length < 2} onClick={() => act(api.submitTicket(form).then(() => setForm({ ...form, content: "" })))}>
            客服代填
          </button>
        </div>
        <div className="kb-form" style={{ marginTop: 10 }}>
          <button disabled={busy} onClick={() => act(api.generateTickets(12, form.activityId || "100301"))} title="按 4 个标签用模板生成 12 张工单，含注入样本">
            工单生成器 × 12
          </button>
          <button disabled={busy || burstRunning} onClick={() => act(api.startBurstDemo(60))} title="真实底座注入 F1，卡住 60 个用户，再由他们按真实记录提交工单">
            突发演示：F1 卡住 60 人
          </button>
          {burst.state !== "IDLE" && (
            <span className="muted">
              {burst.state === "INJECTING" && "正在真实底座上注入 F1（要抽上百次奖，1～2 分钟）…"}
              {burst.state === "FILING" && `卡住 ${burst.stuck} 人，已提交 ${burst.filed ?? 0} 张工单…`}
              {burst.state === "DONE" && `突发演示：卡住 ${burst.stuck} 人，工单已全部提交；突发要连续 2 次满足（约 2～3 分钟）才告警`}
              {burst.state === "FAILED" && <span className="err">突发演示失败：{burst.error}</span>}
            </span>
          )}
        </div>
        {msg && <p className="err">{msg}</p>}
      </section>

      <section className="card">
        <h3>incident</h3>
        {incidents.length === 0 ? (
          <p className="muted">还没有 incident：结果不对、系统报错的工单进来时会开一个，一个人也开</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>状态</th>
                <th>活动 · 标签</th>
                <th>开启 / 最近工单</th>
                <th>突发</th>
                <th>挂靠 · 已分组 · 已核对 · 已出卡 · 已补发 · 已答复 · 转人工 · 核对不一致</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {incidents.map((i) => (
                <tr key={i.incidentKey} className={open === i.incidentKey ? "selected" : ""}>
                  <td>{i.status === "OPEN" ? "进行中" : "已关闭"}</td>
                  <td>
                    {i.activityId} · {name(i.label)}
                  </td>
                  <td>
                    {fmt(i.openedAt)} / {fmt(i.lastTicketAt)}
                  </td>
                  <td>{i.burst ? <span className="err" title={i.burstReason ?? ""}>🔥 {i.burstAt ? fmt(i.burstAt) : ""}</span> : "—"}</td>
                  <td>
                    {i.progress.attached} · {i.progress.grouped} · {i.progress.verified} · {i.progress.carded} · {i.progress.reissued} · {i.progress.answered} · {i.progress.manual} · {i.progress.mismatched}
                  </td>
                  <td>
                    <button className="link" onClick={() => setOpen(open === i.incidentKey ? null : i.incidentKey)}>
                      {open === i.incidentKey ? "收起" : "展开"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <ManualQueue rows={manual} busy={busy} act={act} onOpenRun={onOpenRun} />

      {open && detail && detail.incident.incidentKey === open && <IncidentPanel d={detail} busy={busy} act={act} />}

      <section className="card">
        <h3>最近的工单</h3>
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>来源 · 用户</th>
              <th>内容</th>
              <th>分诊</th>
              <th>依据</th>
              <th>去向 · 给用户的答复</th>
              <th>排查</th>
            </tr>
          </thead>
          <tbody>
            {tickets.map((t) => (
              <tr key={t.ticketId}>
                <td>{fmt(t.createdAt)}</td>
                <td>
                  {SOURCE[t.source] ?? t.source} · <code>{t.userId}</code>
                </td>
                <td>
                  {t.signals?.suspicious && <span title="有注入特征：只打标给员工看，不影响分诊">⚠️ </span>}
                  {t.content}
                </td>
                <td>{name(t.label)}</td>
                <td className="muted">
                  {t.signals ? (
                    <>
                      类别 {t.signals.category ? LABEL_NAMES[t.signals.category] : "—"} · 规则 {t.signals.rule ? LABEL_NAMES[t.signals.rule.label] : "—"} · 模型{" "}
                      {t.signals.model ? LABEL_NAMES[t.signals.model] : t.signals.modelError ? "不可用" : "—"}
                      <div>{t.signals.reason}</div>
                    </>
                  ) : (
                    STATUS[t.status]
                  )}
                </td>
                <td>
                  <div className="muted">
                    {t.label === "RULES_CONFUSED" && t.runId ? "规则答疑" : t.member ? `incident 第 ${t.member.rank} 人 · ${STATUS[t.member.status] ?? t.member.status}` : STATUS[t.status]}
                  </div>
                  {t.userReply.reply}
                  {t.repliedBy && <div className="muted">人工答复 · {t.repliedBy}</div>}
                </td>
                <td>
                  <RunLink t={t} onOpenRun={onOpenRun} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

// 答复这张工单的那次排查：点开就是排查记录
function RunLink({ t, onOpenRun }: { t: TicketRow; onOpenRun: (runId: string) => void }) {
  if (!t.answerRunId) return <span className="muted">—</span>;
  return (
    <button className="link" onClick={() => onOpenRun(t.answerRunId!)} title={t.answerRunIsRep ? "所在组代表的排查：组结论来自它，这个人由代码逐人核对" : "这张工单自己的排查"}>
      {t.answerRunIsRep ? "组代表的排查" : "查看排查"}
    </button>
  );
}

// 人工队列：转人工的组员、分诊失败、规则答疑没检索到条款，且还没人工答复的
function ManualQueue({ rows, busy, act, onOpenRun }: { rows: TicketRow[]; busy: boolean; act: (p: Promise<unknown>) => void; onOpenRun: (runId: string) => void }) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [by, setBy] = useState("客服");
  return (
    <section className="card">
      <h3>人工队列 · {rows.length}</h3>
      <p className="muted">
        自动处理不了的工单都在这里：排查拿不准、单独排查超过每小时上限、无断点却查出根因（分歧）、分诊失败、规则里找不到答案。用户在「我的反馈」里看到"已转人工"，人工答复后以答复为准。
      </p>
      {rows.length === 0 ? (
        <p className="muted">没有待人工处理的工单</p>
      ) : (
        <>
          <div className="kb-form">
            答复人 <input value={by} onChange={(e) => setBy(e.target.value)} style={{ width: 120 }} />
          </div>
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>用户</th>
                <th>内容</th>
                <th>为什么转人工</th>
                <th>处理</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const text = drafts[t.ticketId] ?? "";
                // 系统报错只转值班、不起排查
                const resultTicket = Boolean(t.member) && t.label === "RESULT_WRONG";
                return (
                  <tr key={t.ticketId}>
                    <td>{fmt(t.createdAt)}</td>
                    <td>
                      <code>{t.userId}</code>
                      {t.drawAt && <div className="muted">抽奖 {fmt(t.drawAt)}</div>}
                    </td>
                    <td>{t.content}</td>
                    <td className="muted">
                      {t.member?.result ?? (t.status === "FAILED" ? `分诊失败：${t.error ?? ""}` : t.label === "RULES_CONFUSED" ? "规则里没检索到相关条款" : STATUS[t.status])}
                      <div>
                        <RunLink t={t} onOpenRun={onOpenRun} />
                      </div>
                    </td>
                    <td style={{ minWidth: 280 }}>
                      <textarea rows={2} style={{ width: "100%" }} placeholder="直接回复用户（2～500 字）" value={text} onChange={(e) => setDrafts({ ...drafts, [t.ticketId]: e.target.value })} />
                      <div className="kb-form">
                        <button className="primary" disabled={busy || text.trim().length < 2} onClick={() => act(api.replyTicket(t.ticketId, text.trim(), by.trim() || "客服"))}>
                          直接回复
                        </button>
                        {resultTicket && (
                          <button disabled={busy} onClick={() => act(api.soloRca(t.ticketId))} title="只查这一个人的这次抽奖，结论只用于他自己">
                            发起单独排查
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function IncidentPanel({ d, busy, act }: { d: IncidentDetail; busy: boolean; act: (p: Promise<unknown>) => void }) {
  const b = d.lastBurstCheck;
  return (
    <section className="card">
      <h3>
        incident · {d.incident.activityId} · {name(d.incident.label)}
      </h3>
      <div className="stats">
        {(
          [
            ["挂靠", d.incident.progress.attached],
            ["已分组", d.incident.progress.grouped],
            ["已核对", d.incident.progress.verified],
            ["已出卡", d.incident.progress.carded],
            ["已补发", d.incident.progress.reissued],
            ["核对中", d.incident.progress.pending],
            ["核对不一致", d.incident.progress.mismatched],
          ] as const
        ).map(([k, v]) => (
          <div key={k}>
            <b>{v}</b>
            <span>{k}</span>
          </div>
        ))}
      </div>
      {b && (
        <p className="muted">
          最近一次突发判定（{fmt(new Date(b.minuteMs).toISOString())} 那一分钟）：{b.reason}
        </p>
      )}
      {d.incident.label === "SYSTEM_ERROR" && <p className="muted">系统报错只为计数和告警归并，直接转值班，不起 RCA。</p>}
      {d.groups.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>分组键（阶段 | 不变量 | 错误码）</th>
              <th>类型</th>
              <th>代表排查</th>
              <th>组结论</th>
              <th>人数</th>
            </tr>
          </thead>
          <tbody>
            {d.groups.map((g) => (
              <tr key={g.groupKey}>
                <td>
                  <code>{g.groupKey}</code>
                </td>
                <td>{g.kind === "FAULT" ? "故障" : g.kind === "EXPECTED" ? "预期结果" : "没有断点"}</td>
                <td>
                  {g.kind === "NONE" && <span className="muted">不选代表，逐人单独排查</span>}
                  {g.runId ? <code>{g.runId.slice(0, 12)}</code> : g.kind === "NONE" ? null : "—"}
                  {g.attempts > 1 && <span className="muted"> · 第 {g.attempts} 次</span>}
                  {g.verdict && <span className="muted"> · {g.verdict}</span>}
                </td>
                <td>
                  {g.conclusion ? CONCLUSION[g.conclusion] : g.kind === "NONE" ? "各人各自的结论" : "排查中"}
                  {g.divergent && <span className="err"> · 分歧用例</span>}
                  {g.expectedCode && <span className="muted"> · {g.expectedCode}</span>}
                </td>
                <td className="muted">
                  {Object.entries(g.counts)
                    .map(([s, n]) => `${STATUS[s] ?? s} ${n}`)
                    .join(" · ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {d.ungrouped > 0 && <p className="muted">还有 {d.ungrouped} 人在后台核对队列里（200 人之外按约 5 人/秒核对）</p>}
      {d.cards.map((c) => (
        <CardView key={c.cardId} c={c} busy={busy} act={act} />
      ))}
    </section>
  );
}

function CardView({ c, busy, act }: { c: ReissueCard; busy: boolean; act: (p: Promise<unknown>) => void }) {
  const [exclude, setExclude] = useState<string[]>([]);
  const [approver, setApprover] = useState("演示审批人");
  const editable = c.status === "OPEN";
  return (
    <div className="card approval">
      <header className="card-head">
        <h3>补发审批卡 · {c.members.length} 人</h3>
        <span className="muted">
          {c.status === "OPEN" ? "待审批" : c.status === "EXECUTING" ? "正在逐人补发" : c.status === "DONE" ? `已执行（${c.decidedBy}）` : `已驳回（${c.decidedBy}）`} · 分组 <code>{c.groupKey}</code>
        </span>
      </header>
      <p className="muted">每人一张审批票据、一个幂等键（订单号 + 奖品号），经命令网关验票、过健康门禁、执行前再读一次底座；排队期间已经自己到账的不会补第二次。</p>
      <table>
        <thead>
          <tr>
            {editable && <th>补</th>}
            <th>用户</th>
            <th>订单</th>
            <th>奖品</th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          {c.members.map((m) => (
            <tr key={m.ticketId}>
              {editable && (
                <td>
                  <input
                    type="checkbox"
                    checked={!exclude.includes(m.ticketId)}
                    onChange={(e) => setExclude(e.target.checked ? exclude.filter((x) => x !== m.ticketId) : [...exclude, m.ticketId])}
                  />
                </td>
              )}
              <td>
                <code>{m.userId}</code>
              </td>
              <td>
                <code>{m.orderId}</code>
              </td>
              <td>{m.awardId}</td>
              <td>
                {STATUS[m.status] ?? m.status}
                {m.result && m.status !== "CARDED" && <span className="muted"> · {m.result}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editable && (
        <div className="kb-form" style={{ marginTop: 8 }}>
          审批人 <input value={approver} onChange={(e) => setApprover(e.target.value)} />
          <button className="primary" disabled={busy} onClick={() => act(api.approveCard(c.cardId, approver, exclude))}>
            批准并补发 {c.members.length - exclude.length} 人
          </button>
          <button disabled={busy} onClick={() => act(api.rejectCard(c.cardId, approver, ""))}>
            驳回整张卡
          </button>
        </div>
      )}
    </div>
  );
}
