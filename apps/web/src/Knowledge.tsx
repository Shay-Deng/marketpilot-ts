import { useEffect, useState } from "react";
import { api, type KbResult, type KbStatus } from "./api";

// 知识库页（plan-phase2.md M14）：各知识源的段落数，直接检索看召回和精排的结果（员工范围）

const SOURCE_LABEL: Record<string, string> = {
  ACTIVITY_RULE: "活动规则",
  CONFIG_DICT: "配置字典",
  ERROR_CODE: "错误码",
  CASE_REPORT: "历史结案",
  CODE_SUMMARY: "代码摘要",
  CODE_SOURCE: "代码原文",
};

const EXAMPLES = ["AWARD_TASK_STUCK 怎么处理", "user_award_record 的 award_state 有哪些取值", "大奖要抽几次才能抽中", "发奖任务是在哪里发 MQ 的"];

export function KnowledgePage() {
  const [status, setStatus] = useState<KbStatus | null>(null);
  const [q, setQ] = useState(EXAMPLES[0]!);
  const [activityId, setActivityId] = useState("");
  const [source, setSource] = useState("");
  const [at, setAt] = useState("");
  const [res, setRes] = useState<KbResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  const refresh = () => void api.kbStatus().then(setStatus).catch((e: unknown) => setErr(String(e)));
  useEffect(refresh, []);

  const search = (query = q) => {
    setBusy(true);
    setErr("");
    const params: Record<string, string> = { q: query, topK: "5" };
    if (activityId.trim()) params["activityId"] = activityId.trim();
    if (source) params["source"] = source;
    if (at) params["at"] = new Date(at).toISOString();
    void api
      .kbSearch(params)
      .then(setRes)
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="kb">
      <section className="card">
        <h3>知识库</h3>
        <p className="muted">
          静态知识走检索，实时状态只走读端口工具。检索链路：改写 → 精确 / 关键词 / 向量三路召回 → RRF 融合 → 精排取前 5。活动规则按事件时间选当时生效的版本；代码摘要只存私有库，只有员工能查。
        </p>
        {status?.enabled === false && <p className="err">没有启用知识库</p>}
        {status?.sources && (
          <table>
            <thead>
              <tr>
                <th>知识源</th>
                <th>文档</th>
                <th>段落</th>
                <th>最近入库</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(status.sources).map(([k, v]) => (
                <tr key={k}>
                  <td>{SOURCE_LABEL[k] ?? k}</td>
                  <td>{v.docs}</td>
                  <td>{v.chunks}</td>
                  <td>{v.updatedAt ? new Date(v.updatedAt).toLocaleString() : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {status?.enabled && (
          <p className="muted">
            向量模型 {status.embedModel ?? "—"}（{status.mode === "real" ? "真实模型" : "Mock"}）· 已失效的历史版本段落 {status.retiredChunks ?? 0} 条 ·{" "}
            <button className="link" onClick={() => void api.kbReindex().then(refresh).catch((e: unknown) => setErr(String(e)))}>
              立即重新入库
            </button>
          </p>
        )}
      </section>

      <section className="card">
        <h3>检索</h3>
        <div className="row kb-form">
          <input className="grow" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && search()} maxLength={300} />
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">全部知识源</option>
            {Object.entries(SOURCE_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <input value={activityId} onChange={(e) => setActivityId(e.target.value)} placeholder="活动 id（可选）" size={12} />
          <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} title="事件时间：按它选当时生效的版本" />
          <button className="primary" disabled={busy || q.trim().length < 2} onClick={() => search()}>
            检索
          </button>
        </div>
        <div className="kb-examples">
          {EXAMPLES.map((x) => (
            <button
              key={x}
              className="link"
              onClick={() => {
                setQ(x);
                search(x);
              }}
            >
              {x}
            </button>
          ))}
        </div>
        {err && <p className="err">{err}</p>}
        {res && (
          <>
            <p className="muted">
              改写后：{res.rewritten}
              {res.entities.length ? ` · 实体：${res.entities.join("、")}` : ""}
              {res.degraded.length ? ` · 降级：${res.degraded.join("、")}` : ""}
            </p>
            {res.hits.length === 0 && <p className="muted">没有相关段落</p>}
            <ol className="kb-hits">
              {res.hits.map((h) => (
                <li key={h.chunkId}>
                  <div className="kb-hit-head" onClick={() => setOpen(open === h.chunkId ? null : h.chunkId)}>
                    <span className="badge">{SOURCE_LABEL[h.source] ?? h.source}</span>
                    <strong>{h.title}</strong>
                    <span className="muted">
                      精排 {h.score.toFixed(3)} · 精确 {h.ranks.exact ?? "—"} / 关键词 {h.ranks.keyword ?? "—"} / 向量 {h.ranks.vector ?? "—"} · {h.version}
                    </span>
                  </div>
                  <pre className={open === h.chunkId ? "kb-content open" : "kb-content"}>{h.content}</pre>
                </li>
              ))}
            </ol>
          </>
        )}
      </section>
    </div>
  );
}
