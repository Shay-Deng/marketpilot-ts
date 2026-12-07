import { useEffect, useState } from "react";
import { api, type OpinionIncident, type OpinionStatus, type OpinionText } from "./api";

// 舆情页（plan-phase2.md M15）：快路径是工作流不是 Agent——分类、计数、突发检测都由代码完成，模型只看长尾
//   剧本按真实时间发文本，突发按 1 分钟窗口、连续 2 个窗口满足才告警，所以要等 2～3 分钟

const LEVEL_LABEL: Record<string, string> = { RULE: "规则", KNN: "近邻", LLM: "模型", NONE: "待人工" };
const fmt = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour12: false });

export function OpinionPage() {
  const [status, setStatus] = useState<OpinionStatus | null>(null);
  const [incidents, setIncidents] = useState<OpinionIncident[]>([]);
  const [texts, setTexts] = useState<OpinionText[]>([]);
  const [pendingOnly, setPendingOnly] = useState(false);
  const [activityId, setActivityId] = useState("100301");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = () => {
    Promise.all([api.opinionStatus(), api.opinionIncidents(), api.opinionTexts({ limit: "40", ...(pendingOnly ? { pending: "1" } : {}) })])
      .then(([s, i, t]) => {
        setStatus(s);
        setIncidents(i);
        setTexts(t);
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  };
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [pendingOnly]);

  const inject = (id: string) => {
    setBusy(true);
    setErr("");
    api
      .opinionInject(id, activityId)
      .then(refresh)
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const review = (t: OpinionText, label: string) => void api.opinionReview(t.textId, label).then(refresh).catch((e: unknown) => setErr(String(e)));
  const name = (l: string | null) => (l ? (status?.labels[l] ?? l) : "待人工");
  const lv = status?.lastHour.levels ?? {};

  return (
    <div className="kb opinion">
      <section className="card">
        <h3>舆情快路径</h3>
        <p className="muted">
          反馈、工单、评论进文本流 → 三级分类（规则 → 已标注样本的向量近邻 → 模型只看长尾）→ 按 (活动, 标签, 分钟) 计去重人数 → 影响率超过过去 60 分钟中位数的 3 倍、且影响人数 ≥ 50，连续 2 个窗口才告警。
          「奖品未到账」突发对代表用户触发一次 RCA，同一事件不重复触发。计数、阈值、判定全部由代码算，模型挂了照样告警。
        </p>
        {status && (
          <p>
            最近 1 小时 {status.lastHour.total} 条：
            {Object.entries(LEVEL_LABEL).map(([k, v]) => ` ${v} ${lv[k] ?? 0}`).join(" ·")}
            {status.lastHour.twoLevelShare !== null && `；前两级 ${(status.lastHour.twoLevelShare * 100).toFixed(1)}%`}
            {" "}· 待人工 {status.pendingReview} · 进行中事件 {status.openIncidents} · 样本库 {Object.entries(status.samples).map(([k, v]) => `${k === "SEED" ? "种子" : "人审"} ${v}`).join(" / ")} · 文本流积压 {status.stream.pending}
          </p>
        )}
        <div className="kb-form">
          活动
          <input value={activityId} onChange={(e) => setActivityId(e.target.value)} style={{ width: 90 }} />
          {status?.scenarios.map((s) => (
            <button key={s.id} disabled={busy || Boolean(status.scenario)} onClick={() => inject(s.id)} title={s.name}>
              {s.id} {s.label ? name(s.label) : "平时"}
            </button>
          ))}
        </div>
        {status?.scenario && (
          <p className="muted">
            正在跑 {status.scenario.scenario}（{status.scenario.name}），共 {status.scenario.texts} 条，{fmt(status.scenario.endsAt)} 发完
          </p>
        )}
        {err && <p className="err">{err}</p>}
      </section>

      <section className="card">
        <h3>突发事件</h3>
        {incidents.length === 0 ? (
          <p className="muted">还没有突发</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>状态</th>
                <th>活动</th>
                <th>标签</th>
                <th>开始 → 告警</th>
                <th>影响人数（合计 / 单分钟峰值）</th>
                <th>判定</th>
                <th>触发的 RCA</th>
              </tr>
            </thead>
            <tbody>
              {incidents.map((i) => (
                <tr key={i.incidentKey}>
                  <td>{i.status === "OPEN" ? "进行中" : "已结束"}</td>
                  <td>{i.activityId}</td>
                  <td>{name(i.label)}</td>
                  <td>
                    {fmt(i.startedAt)} → {fmt(i.alertedAt)}
                  </td>
                  <td>
                    {i.affected} / {i.peakAffected}
                  </td>
                  <td>{i.mode === "RATE" ? `影响率 ${i.rate}‰，基线 ${i.baseline}‰` : `按人数（没有参与人数），基线 ${i.baseline} 人`}</td>
                  <td>
                    {i.rcaRuns.length === 0
                      ? "—"
                      : i.rcaRuns.map((r) => (
                          <div key={r.runId}>
                            {r.reason === "OPEN" ? "开始" : "翻倍复查"}：{r.runId} · {r.status}
                            {r.verdict ? ` · ${r.verdict}` : ""}
                          </div>
                        ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <h3>
          最近的文本{" "}
          <label className="muted">
            <input type="checkbox" checked={pendingOnly} onChange={(e) => setPendingOnly(e.target.checked)} /> 只看待人工
          </label>
        </h3>
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>来源</th>
              <th>文本</th>
              <th>分类</th>
              <th>依据</th>
              <th>复核</th>
            </tr>
          </thead>
          <tbody>
            {texts.map((t) => (
              <tr key={t.textId}>
                <td>{fmt(t.at)}</td>
                <td>{t.source === "SIM" ? "剧本" : t.source === "FEEDBACK" ? "抽奖页" : t.source}</td>
                <td>
                  {t.suspicious && <span title="有注入特征：只打标，不影响分类">⚠️ </span>}
                  {t.text}
                </td>
                <td>
                  {name(t.label)} · {LEVEL_LABEL[t.level]}
                  {t.simLabel && t.simLabel !== t.label && <span className="err"> （剧本标的是 {name(t.simLabel)}）</span>}
                </td>
                <td className="muted">{t.detail}</td>
                <td>
                  {t.reviewedLabel ? (
                    `已复核：${name(t.reviewedLabel)}`
                  ) : (
                    <select value="" onChange={(e) => e.target.value && review(t, e.target.value)}>
                      <option value="">改成…</option>
                      {Object.entries(status?.labels ?? {}).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
