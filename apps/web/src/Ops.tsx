import { useEffect, useState } from "react";
import { ApiError, api, type RaffleOrderPage, type RaffleStats } from "./api";
import { DegradeCard, type DegradeState } from "./Degrade";

// 运营统计（不经过 Agent）：抽奖结果的明细查询和低频统计都查 ES（底座 canal 从 MySQL 同步过去），
// 页面标出 ES 同步到了哪一刻；实时指标不在 ES 上算

const RANGES = [
  { key: "1h", label: "最近 1 小时", ms: 3600_000, interval: "5m" },
  { key: "24h", label: "最近 24 小时", ms: 86_400_000, interval: "1h" },
  { key: "7d", label: "最近 7 天", ms: 7 * 86_400_000, interval: "1d" },
] as const;

const STATE_LABEL: Record<string, string> = { create: "已下单未抽", used: "已抽奖", cancel: "已取消" };

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function lag(syncedUpTo: string | null | undefined, asOf: string | undefined): string {
  if (!syncedUpTo || !asOf) return "未知";
  const s = Math.max(0, Math.round((Date.parse(asOf) - Date.parse(syncedUpTo)) / 1000));
  return s < 60 ? `${s} 秒前` : s < 3600 ? `${Math.round(s / 60)} 分钟前` : `${Math.round(s / 3600)} 小时前`;
}

export function OpsPage({ degrade }: { degrade: DegradeState }) {
  const [activityId, setActivityId] = useState("100301");
  const [range, setRange] = useState<(typeof RANGES)[number]["key"]>("24h");
  const [userId, setUserId] = useState("");
  const [state, setState] = useState("");
  const [stats, setStats] = useState<RaffleStats | null>(null);
  const [orders, setOrders] = useState<RaffleOrderPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = async () => {
    const r = RANGES.find((x) => x.key === range)!;
    const now = Date.now();
    const from = iso(now - r.ms);
    const to = iso(now + 60_000);
    setBusy(true);
    setErr("");
    try {
      const [s, o] = await Promise.all([
        api.raffleStats({ activityId, from, to, interval: r.interval }),
        api.raffleOrders({ activityId, from, to, size: "50", ...(userId.trim() ? { userId: userId.trim() } : {}), ...(state ? { state } : {}) }),
      ]);
      setStats(s);
      setOrders(o);
    } catch (x) {
      setErr(x instanceof ApiError && x.status === 404 ? "没有配置真实底座（AGENT_ADAPTER_URL），运营统计只在接真实底座时可用" : x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void load();
  }, [range]);

  const hist = (stats?.histogram ?? []) as { at: string; count: number }[];
  const max = Math.max(1, ...hist.map((h) => h.count));

  return (
    <div className="ops">
      <DegradeCard d={degrade} />
      <section className="card">
        <h3>抽奖结果统计（ES）</h3>
        <form
          className="row filters"
          onSubmit={(e) => {
            e.preventDefault();
            void load();
          }}
        >
          <label>
            活动 <input value={activityId} onChange={(e) => setActivityId(e.target.value)} size={10} />
          </label>
          <label>
            用户 <input value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="可选" size={14} />
          </label>
          <label>
            状态
            <select value={state} onChange={(e) => setState(e.target.value)}>
              <option value="">全部</option>
              {Object.entries(STATE_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <div className="base-switch">
            {RANGES.map((r) => (
              <button type="button" key={r.key} className={range === r.key ? "active" : ""} onClick={() => setRange(r.key)}>
                {r.label}
              </button>
            ))}
          </div>
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "查询中…" : "查询"}
          </button>
        </form>
        {err && <p className="err">{err}</p>}
        {stats && (
          <>
            <div className="stats">
              <div>
                <b>{stats.totalRaffleOrders ?? 0}</b>
                <span>抽奖单</span>
              </div>
              {Object.entries(stats.byState ?? {}).map(([k, v]) => (
                <div key={k}>
                  <b>{v}</b>
                  <span>{STATE_LABEL[k] ?? k}</span>
                </div>
              ))}
              <div>
                <b>{stats.activityOrders ?? 0}</b>
                <span>活动参与单</span>
              </div>
              <div>
                <b>{lag(stats.syncedUpTo, stats.dataAsOf)}</b>
                <span>ES 同步到</span>
              </div>
            </div>
            {hist.length > 0 && (
              <div className="histogram" title="按时间分桶的抽奖单数">
                {hist.map((h) => (
                  <div key={h.at} className="bar" style={{ height: `${Math.round((h.count / max) * 100)}%` }} title={`${new Date(h.at).toLocaleString()} · ${h.count}`} />
                ))}
              </div>
            )}
          </>
        )}
      </section>
      {orders && (
        <section className="card">
          <h3>
            抽奖单明细 <span className="muted">共 {orders.total} 条，显示最近 {orders.orders.length} 条</span>
          </h3>
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>用户</th>
                <th>订单</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {orders.orders.map((o) => (
                <tr key={String(o["orderId"])}>
                  <td>{new Date(String(o["at"])).toLocaleString()}</td>
                  <td>
                    <code>{String(o["userId"])}</code>
                  </td>
                  <td>
                    <code>{String(o["orderId"])}</code>
                  </td>
                  <td>{STATE_LABEL[String(o["state"])] ?? String(o["state"])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
