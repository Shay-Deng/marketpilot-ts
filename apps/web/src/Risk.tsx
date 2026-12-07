import { useEffect, useState } from "react";
import {
  ApiError,
  api,
  type RiskChange,
  type RiskInjected,
  type RiskProfile,
  type RiskStatus,
} from "./api";
import { type JudgeSeed, RiskJudge } from "./RiskJudge";

// 风控研判（plan-phase2.md M12）：行为剧本 R1–R5 在底座上真实抽奖，同时扮演风控中台写画像和变更流水；
// 下面的"中台变更流水"就是"从中台系统中读取风控结果"的增量拉取：按 seq 往后拉，撤销和过期也是一条变更。
// 下面的「③ 风控研判」是 M16 的研判 Agent：告警或手动发起 → 研判过程 → 简报 → 批次审批

const LEVEL_LABEL: Record<string, string> = {
  HIGH: "高",
  MEDIUM_HIGH: "中高",
  MEDIUM: "中",
  LOW: "低",
};
const OP_LABEL: Record<string, string> = {
  UPSERT: "新增 / 更新",
  EXPIRE: "过期",
  REVOKE: "撤销",
};

function pct(a: number, b: number): string {
  return b === 0 ? "-" : `${((a / b) * 100).toFixed(1)}%`;
}

export function RiskPage() {
  const [status, setStatus] = useState<RiskStatus | null>(null);
  const [scenario, setScenario] = useState("R1");
  const [injected, setInjected] = useState<RiskInjected | null>(null);
  const [showAnswer, setShowAnswer] = useState(false);
  // 增量同步的游标：下一次从这个 seq 之后拉
  const [cursor, setCursor] = useState<number | null>(null);
  const [changes, setChanges] = useState<RiskChange[]>([]);
  const [latestSeq, setLatestSeq] = useState<number | null>(null);
  const [profile, setProfile] = useState<RiskProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [seed, setSeed] = useState<JudgeSeed | null>(null);

  useEffect(() => {
    void api
      .riskStatus()
      .then((s) => {
        setStatus(s);
        // 打开页面时从最新序号开始同步，只看之后的变更
        if (s.latestSeq !== undefined) {
          setCursor(s.latestSeq);
          setLatestSeq(s.latestSeq);
        }
      })
      .catch(() => setStatus({ configured: false, scenarios: [] }));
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

  // 按 seq 增量拉取，直到追上最新序号（每页最多 200 条）
  const pull = async (from: number) => {
    let since = from;
    const got: RiskChange[] = [];
    for (let i = 0; i < 10; i++) {
      const page = await api.riskChanges(since);
      got.push(...page.changes);
      since = page.nextSeq;
      setLatestSeq(page.latestSeq);
      if (page.changes.length === 0 || since >= page.latestSeq) break;
    }
    setChanges((old) => [...got.reverse(), ...old].slice(0, 300));
    setCursor(since);
  };

  const current = status?.scenarios.find((s) => s.id === scenario);
  const notes = injected?.notes;
  const draws = notes?.draws;

  return (
    <div className="demo risk">
      <section className="card setup">
        <h3>① 行为剧本</h3>
        <div className="base-switch">
          {status?.configured ? (
            <span className="muted">
              风控中台（模拟外部系统）· 最新变更序号 {latestSeq ?? "-"} · 已同步到 {cursor ?? "-"}
            </span>
          ) : (
            status && <span className="muted">没有配置真实底座（AGENT_ADAPTER_URL），行为剧本不可用</span>
          )}
          {status?.error && <span className="err">{status.error}</span>}
        </div>
        <div className="scenarios">
          {(status?.scenarios ?? []).map((s) => (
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
        <p className="muted">
          在底座上真实地充值、抽奖（约 10～30 秒），同时扮演风控中台写风险画像和变更流水、扮演增长系统写拉新计划和注册归因。中台的标注有误差：会漏标，也会误标。
          {current ? ` ${current.how}` : ""}
        </p>
        <button
          className="primary"
          disabled={busy || !status?.configured}
          onClick={() =>
            void guard(async () => {
              const before = cursor ?? 0;
              const t0 = Date.now();
              const r = await api.riskInject(scenario);
              setInjected(r);
              // 研判时间窗：剧本开始前 10 秒到结束后 30 秒（按本机耗时推算，避开服务器和本机的时钟差）
              const end = Date.parse(r.reportedAt);
              setSeed({ activityId: r.activityId, from: new Date(end - (Date.now() - t0) - 10_000).toISOString(), to: new Date(end + 30_000).toISOString(), note: `剧本 ${r.scenario}` });
              setShowAnswer(false);
              setProfile(null);
              await pull(before);
            })
          }
        >
          {busy ? "执行中…" : "执行剧本"}
        </button>

        {injected && notes && (
          <>
            <div className="meta">
              活动 <code>{injected.activityId}</code> · 剧本 {injected.scenario}「{injected.title}」 · 变更序号{" "}
              {notes.changeSeq ? `${notes.changeSeq.from}～${notes.changeSeq.to}` : "-"}
            </div>
            <ul className="facts">
              {notes.batch && (
                <li>
                  本批账号 {notes.batch.length} 个
                  {notes.labeled !== undefined && `，中台标出 ${notes.labeled} 个`}
                  {notes.missed && notes.missed.length > 0 && `，漏标 ${notes.missed.length} 个`}
                  {notes.falsePositives && notes.falsePositives.length > 0 && `，另误标正常用户 ${notes.falsePositives.length} 个`}
                </li>
              )}
              {notes.gangId && (
                <li>
                  中台团伙 <code>{notes.gangId}</code>
                </li>
              )}
              {notes.planId && (
                <li>
                  增长系统里有报备的拉新计划 <code>{notes.planId}</code>
                </li>
              )}
              {notes.change && <li>配置变更：{notes.change}</li>}
              {notes.strategyVersion && (
                <li>
                  中台策略版本 <code>{notes.strategyVersion}</code>
                </li>
              )}
              {draws && (
                <li>
                  真实抽奖 {draws.total} 次（{draws.users} 人），高价值奖品 {draws.highValue} 次；本批账号 {draws.batchDraws} 次，高价值{" "}
                  {draws.batchHighValue} 次（{pct(draws.batchHighValue, draws.batchDraws)}，其余用户{" "}
                  {pct(draws.highValue - draws.batchHighValue, draws.total - draws.batchDraws)}）
                </li>
              )}
            </ul>
            <h3>② 风控告警</h3>
            <p>{injected.ticketText}</p>
            <div className="row">
              <button className="link" onClick={() => setShowAnswer((x) => !x)}>
                {showAnswer ? "隐藏" : "显示"}标准答案
              </button>
            </div>
            {showAnswer && (
              <div className="answer">
                期望研判结论：<b>{injected.expected.verdict}</b>
              </div>
            )}
          </>
        )}
        {err && <p className="err">{err}</p>}
      </section>

      <RiskJudge seed={seed} />

      <section className="card">
        <h3>从中台系统中读取风控结果（按 seq 增量）</h3>
        <div className="row">
          <button
            disabled={busy || cursor === null}
            onClick={() => void guard(() => pull(cursor ?? 0))}
          >
            增量拉取
          </button>
          <span className="muted">
            新增、升降级、过期、撤销都是一条变更；使用方只按序号往后拉，不做全量刷新。
          </span>
        </div>
        {changes.length === 0 ? (
          <p className="muted">还没有拉到变更。执行一个剧本，或点「增量拉取」。</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>seq</th>
                <th>主体</th>
                <th>变更</th>
                <th>等级</th>
                <th>标签</th>
                <th>团伙</th>
                <th>状态</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {changes.map((c) => (
                <tr key={c.seq}>
                  <td>{c.seq}</td>
                  <td>
                    <span className="muted">{c.subjectType === "ACCOUNT" ? "账号" : c.subjectType === "DEVICE" ? "设备" : c.subjectType}</span>{" "}
                    <code>{c.subjectValue}</code>
                  </td>
                  <td>{OP_LABEL[c.op] ?? c.op}</td>
                  <td>{LEVEL_LABEL[c.riskLevel] ?? c.riskLevel}</td>
                  <td className="labels">{c.riskLabels.join(" ")}</td>
                  <td>{c.gangId ?? ""}</td>
                  <td>
                    {c.status} · v{c.version}
                  </td>
                  <td className="actions">
                    <button
                      className="link"
                      disabled={busy}
                      onClick={() => void guard(async () => setProfile(await api.riskProfile(c.subjectType, c.subjectValue)))}
                    >
                      画像
                    </button>
                    {c.op === "UPSERT" && c.status === "ACTIVE" && (
                      <>
                        <button
                          className="link"
                          disabled={busy}
                          title="让模拟中台撤销这条画像（例如申诉成立）"
                          onClick={() =>
                            void guard(async () => {
                              await api.riskMock("revoke", c.subjectType, c.subjectValue);
                              await pull(cursor ?? 0);
                            })
                          }
                        >
                          撤销
                        </button>
                        <button
                          className="link"
                          disabled={busy}
                          title="让模拟中台把这条画像提前过期"
                          onClick={() =>
                            void guard(async () => {
                              await api.riskMock("expire", c.subjectType, c.subjectValue);
                              await pull(cursor ?? 0);
                            })
                          }
                        >
                          过期
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {profile && (
          <div className="profile">
            <h4>
              画像 <code>{profile.subjectValue}</code> · 风险分 {profile.riskScore}（{LEVEL_LABEL[profile.riskLevel] ?? profile.riskLevel}）· 中台建议{" "}
              {profile.suggestion} · {profile.status} v{profile.version}
              {profile.strategyVersion && ` · 策略 ${profile.strategyVersion}`}
            </h4>
            <ul>
              {profile.hitReasons.map((r, i) => (
                <li key={i}>
                  <code>{r.code}</code> {r.desc}（权重 {r.weight}）
                </li>
              ))}
            </ul>
            <p className="muted">
              中台的建议只作参考：活动级动作由本项目的代码规则决定，只有网络类标签的不处置。
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
