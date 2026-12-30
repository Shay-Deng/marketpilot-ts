import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { RunPanel } from "../RunPanel";
import "../styles.css";
import "./replay.css";
import { CASES, setInstant } from "./player";

// 排查回放页（静态，不连服务器）：选一张工单，按录制时的节奏播放 Agent 的排查过程

const day = (iso: string) => new Date(iso).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" });

function Replay() {
  const [id, setId] = useState(() => CASES.find((c) => `#${c.id}` === window.location.hash)?.id ?? CASES[0]!.id);
  // 每次开始播放换一个 key，让面板从头来；0 表示还没开始
  const [round, setRound] = useState(0);
  const c = CASES.find((x) => x.id === id)!;
  // 排查过程在首屏以下，开始播放就滚过去
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (round > 0) panel.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [round]);
  const start = (instant: boolean) => {
    setInstant(instant);
    setRound((n) => n + 1);
  };
  return (
    <main className="replay">
      <header className="replay-top">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-text">
            <strong>MarketPilot</strong>
            <span className="muted">抽奖链路根因排查 Agent</span>
          </span>
        </div>
        <a href="./index.html">项目说明 →</a>
      </header>
      <p className="replay-banner">
        <b>这是录制回放，不用邀请码。</b>
        服务器按需开启，这里播放的是在真实底座（MySQL / Redis / RabbitMQ / ES）上跑过的排查：过程、证据、报告都是当时的原始记录，按当时的节奏播放。完整系统可以在面试时现场演示。
      </p>
      <section className="card setup">
        <h3>① 选一张客服工单</h3>
        <div className="scenarios">
          {CASES.map((x) => (
            <button
              key={x.id}
              className={`scenario ${id === x.id ? "active" : ""}`}
              onClick={() => {
                setId(x.id);
                setRound(0);
                window.history.replaceState(null, "", `#${x.id}`);
              }}
            >
              <b>{x.title}</b>
              <span>{x.hint}</span>
            </button>
          ))}
        </div>
        <blockquote className="ticket-quote">{c.rec.ticketText}</blockquote>
        <p className="muted">
          录制于 {day(c.rec.createdAt)}。{c.note}
        </p>
        <div className="row">
          <button className="primary" onClick={() => start(false)}>
            {round ? "重新播放" : "② 开始排查"}
          </button>
          <button className="link" onClick={() => start(true)}>
            直接看结果
          </button>
        </div>
      </section>
      {round > 0 ? (
        <div ref={panel}>
          <RunPanel key={`${id}-${round}`} runId={c.rec.runId} realBase />
        </div>
      ) : (
        <section className="card intro">
          <h3>它怎么排查</h3>
          <ol>
            <li>先从工单里抽出用户和活动，后面的步骤不再看工单原文，防止提示注入</li>
            <li>并发查询抽奖链路 8 个阶段的记录</li>
            <li>代码按每个阶段该满足的条件逐段检查，找到第一个断点，这一步不用模型</li>
            <li>模型提出假设、选下一个要查的数据；代码算出同时段还有多少人异常、断点前有没有变更</li>
            <li>报告必须引用证据，置信度和处置建议由代码给；补发要人工批准</li>
          </ol>
        </section>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Replay />
  </StrictMode>,
);
