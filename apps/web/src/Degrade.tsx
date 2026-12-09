import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, type DegradeStatus } from "./api";

// 一键降级（底座自带的 DCC 降级开关）：降级期间底座抽奖接口全部返回「活动已降级」，最长 5 分钟后自动恢复。
// 状态由 App 统一轮询：降级中整个排查台套红框、顶部横幅倒计时；按钮在运营统计页

export interface DegradeState {
  // null：还没查到；available=false：没接真实底座，不显示
  status: DegradeStatus | null;
  available: boolean;
  // 服务器时间 - 本地时间，倒计时按服务器的到点时间算
  skewMs: number;
  refresh: () => Promise<void>;
  set: (s: DegradeStatus) => void;
}

export function useDegrade(enabled: boolean): DegradeState {
  const [status, setStatus] = useState<DegradeStatus | null>(null);
  const [available, setAvailable] = useState(true);
  const [skewMs, setSkew] = useState(0);
  const stopped = useRef(false);

  const set = useCallback((s: DegradeStatus) => {
    setStatus(s);
    setSkew(Date.parse(s.now) - Date.now());
  }, []);

  const refresh = useCallback(async () => {
    if (stopped.current) return;
    try {
      set(await api.degradeStatus());
    } catch (x) {
      // 没接真实底座：不再轮询；其他错误（网络抖动）下一轮再试
      if (x instanceof ApiError && (x.status === 404 || x.status === 401 || x.status === 403)) {
        stopped.current = true;
        setAvailable(false);
      }
    }
  }, [set]);

  const degraded = !!status?.degraded;
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    // 降级中 3 秒一查（自动恢复后尽快撤掉红框），平时 15 秒一查（别人从别处降级也能看到）
    const t = setInterval(() => void refresh(), degraded ? 3_000 : 15_000);
    return () => clearInterval(t);
  }, [enabled, degraded, refresh]);

  return { status, available, skewMs, refresh, set };
}

// 剩余秒数，每秒走一次
function useRemaining(d: DegradeState): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!d.status?.degraded) return;
    const t = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, [d.status?.degraded]);
  if (!d.status?.degraded || !d.status.expiresAt) return 0;
  return Math.max(0, Math.ceil((Date.parse(d.status.expiresAt) - (Date.now() + d.skewMs)) / 1000));
}

function mmss(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

// 页面顶部的红色横幅：所有页面都显示
export function DegradeBanner({ d }: { d: DegradeState }) {
  const left = useRemaining(d);
  if (!d.available || !d.status?.degraded) return null;
  return (
    <div className="degrade-banner" role="alert">
      <strong>系统正在降级</strong>
      <span>抽奖接口暂停服务，用户抽奖会看到「活动已降级」</span>
      <span className="muted-on-red">
        {d.status.openedBy} 发起 · 原因：{d.status.reason}
      </span>
      <span className="degrade-count">{left > 0 ? `${mmss(left)} 后自动恢复` : "正在自动恢复…"}</span>
    </div>
  );
}

// 运营统计页上的降级卡片：降级 / 恢复都要确认一次
export function DegradeCard({ d }: { d: DegradeState }) {
  const left = useRemaining(d);
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState("");
  const [operator, setOperator] = useState("值班运营");
  const [busy, setBusy] = useState(false);
  // 结果提示记下当时是否在降级：状态变了（比如到点自动恢复）就不再显示旧提示
  const [msg, setMsg] = useState<{ ok: boolean; text: string; degraded: boolean } | null>(null);

  if (!d.available) return null;
  const s = d.status;
  const minutes = Math.round((s?.maxSeconds ?? 300) / 60);

  const act = async (fn: () => Promise<{ status: string; message?: string; state: DegradeStatus }>) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      d.set(r.state);
      setMsg({ ok: r.status === "DONE" || r.status === "ALREADY_DONE", text: r.message ?? r.status, degraded: r.state.degraded });
      setConfirming(false);
      setReason("");
    } catch (x) {
      setMsg({ ok: false, text: x instanceof Error ? x.message : String(x), degraded: !!d.status?.degraded });
      void d.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`card degrade-card${s?.degraded ? " on" : ""}`}>
      <div className="degrade-card-head">
        <h3>一键降级</h3>
        <span className={`pill ${s?.degraded ? "failed" : "completed"}`}>{s === null ? "查询中" : s.degraded ? `降级中 · ${mmss(left)}` : "正常服务"}</span>
      </div>
      <p className="muted">
        打开底座自带的降级开关：全站抽奖接口直接返回「活动已降级」，不下单、不扣额度。用于发奖配置出错、下游故障时先止损。每次最长 {minutes}{" "}
        分钟，到点自动恢复；降级和恢复都走命令网关的票据、幂等和审计，执行后用一次探测抽奖确认底座真的生效。
      </p>

      {s?.degraded ? (
        <div className="degrade-actions">
          <span>
            {s.openedBy} 于 {s.openedAt ? new Date(s.openedAt).toLocaleTimeString() : "?"} 发起，原因：{s.reason}
          </span>
          {confirming ? (
            <>
              <button className="primary" disabled={busy} onClick={() => void act(() => api.degradeOff(s.windowId!, operator))}>
                {busy ? "恢复中…" : "确认立即恢复"}
              </button>
              <button disabled={busy} onClick={() => setConfirming(false)}>
                取消
              </button>
            </>
          ) : (
            <button className="primary" onClick={() => setConfirming(true)}>
              立即恢复
            </button>
          )}
        </div>
      ) : confirming ? (
        <div className="degrade-actions">
          <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={100} placeholder="降级原因（必填，进审计）" autoFocus />
          <input className="approver" value={operator} onChange={(e) => setOperator(e.target.value)} maxLength={32} placeholder="操作人" />
          <button className="danger" disabled={busy || !reason.trim() || !operator.trim()} onClick={() => void act(() => api.degradeOn(reason.trim(), operator.trim()))}>
            {busy ? "降级中…" : `确认降级 ${minutes} 分钟`}
          </button>
          <button disabled={busy} onClick={() => setConfirming(false)}>
            取消
          </button>
        </div>
      ) : (
        <div className="degrade-actions">
          <button className="danger" disabled={s === null} onClick={() => setConfirming(true)}>
            一键降级
          </button>
          {s?.last ? (
            <span className="muted">
              上次：{new Date(s.last.openedAt).toLocaleString()} · {s.last.openedBy} ·{" "}
              {s.last.closeReason === "AUTO" ? "到点自动恢复" : s.last.closeReason === "MANUAL" ? `${s.last.closedBy} 手动恢复` : "开关没打开，未生效"}
            </span>
          ) : null}
        </div>
      )}
      {msg && msg.degraded === !!s?.degraded ? <p className={msg.ok ? "degrade-ok" : "err"}>{msg.text}</p> : null}
    </section>
  );
}
