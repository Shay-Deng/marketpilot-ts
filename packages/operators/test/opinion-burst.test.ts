import { describe, expect, it } from "vitest";
import { DEFAULT_BURST_PARAMS, emptyBurstState, evaluateBurstWindow, type OpinionWindow } from "../src/index.js";

// 舆情突发（design §识别：舆情突发、§不重复触发）
// 影响率 = 每千名参与用户里的影响人数；基线 = 过去 60 分钟影响率的中位数；超过基线 k 倍且影响人数 ≥ N，连续 2 个窗口才告警
const M = 60_000;
const P = DEFAULT_BURST_PARAMS;

// 过去 60 分钟：每分钟 2000 人参与、2 人投诉（1‰）
const calm = (endMs: number, n = 60, participants = 2000, affected = 2): OpinionWindow[] =>
  Array.from({ length: n }, (_, i) => ({ minuteMs: endMs - (n - i) * M, participants, affected }));

function run(history: OpinionWindow[], next: OpinionWindow[]) {
  let state = emptyBurstState();
  const all = [...history];
  const out = [];
  for (const w of next) {
    const r = evaluateBurstWindow({ history: all.slice(-P.baselineMinutes), current: w, state, params: P });
    state = r.state;
    out.push(r);
    all.push(w);
  }
  return out;
}

describe("evaluateBurstWindow", () => {
  const t0 = 1_000 * M;

  it("连续 2 个窗口满足才告警，事件开始时间是第一个满足的窗口", () => {
    const r = run(calm(t0), [
      { minuteMs: t0, participants: 2000, affected: 60 },
      { minuteMs: t0 + M, participants: 2000, affected: 70 },
    ]);
    expect(r[0]!.decision.burst).toBe(true);
    expect(r[0]!.event).toBeNull();
    expect(r[1]!.event).toBe("OPEN");
    expect(r[1]!.state.open?.startMs).toBe(t0);
    expect(r[1]!.decision.mode).toBe("RATE");
    // 70 / 2000 × 1000 = 35‰，基线 1‰
    expect(r[1]!.decision.rate).toBe(35);
    expect(r[1]!.decision.baseline).toBe(1);
  });

  it("只有一个窗口满足：不告警", () => {
    const r = run(calm(t0), [
      { minuteMs: t0, participants: 2000, affected: 60 },
      { minuteMs: t0 + M, participants: 2000, affected: 2 },
    ]);
    expect(r.map((x) => x.event)).toEqual([null, null]);
  });

  it("小基数：1 人变 3 人是 3 倍，但不够 N 人，不算事件", () => {
    const r = run(calm(t0, 60, 100, 1), [
      { minuteMs: t0, participants: 100, affected: 3 },
      { minuteMs: t0 + M, participants: 100, affected: 4 },
    ]);
    expect(r.every((x) => !x.decision.burst)).toBe(true);
    expect(r[0]!.decision.reason).toContain("人数");
  });

  it("大促零点：参与人数涨 10 倍、投诉跟着涨 10 倍，影响率不变，不算突发", () => {
    const r = run(calm(t0, 60, 2000, 10), [
      { minuteMs: t0, participants: 20000, affected: 100 },
      { minuteMs: t0 + M, participants: 20000, affected: 110 },
      { minuteMs: t0 + 2 * M, participants: 20000, affected: 95 },
    ]);
    expect(r.every((x) => !x.decision.burst)).toBe(true);
    expect(r[0]!.decision.reason).toContain("倍");
  });

  it("突发持续多个窗口只算一个事件；安静 30 分钟后关闭", () => {
    const burst = Array.from({ length: 5 }, (_, i) => ({ minuteMs: t0 + i * M, participants: 2000, affected: 80 }));
    const quiet = Array.from({ length: 31 }, (_, i) => ({ minuteMs: t0 + (5 + i) * M, participants: 2000, affected: 2 }));
    const r = run(calm(t0), [...burst, ...quiet]);
    const events = r.map((x) => x.event).filter(Boolean);
    expect(events).toEqual(["OPEN", "CLOSE"]);
    // 最后一个突发窗口是 t0+4M，安静满 30 分钟（t0+34M 那个窗口结束时）才关
    const closeAt = r.findIndex((x) => x.event === "CLOSE");
    expect(r[closeAt]!.state.open).toBeNull();
    expect(burst.length + quiet.findIndex((w) => w.minuteMs - (t0 + 4 * M) >= 30 * M)).toBe(closeAt);
  });

  it("事件期间影响人数翻倍：报一次复查，只报一次", () => {
    const r = run(calm(t0), [
      { minuteMs: t0, participants: 2000, affected: 60 },
      { minuteMs: t0 + M, participants: 2000, affected: 60 },
      { minuteMs: t0 + 2 * M, participants: 2000, affected: 130 },
      { minuteMs: t0 + 3 * M, participants: 2000, affected: 200 },
    ]);
    expect(r.map((x) => x.event)).toEqual([null, "OPEN", "DOUBLED", null]);
    expect(r[3]!.state.open?.peakAffected).toBe(200);
  });

  it("没有参与人数（行为流没开或降级）：退回绝对人数，和过去人数的中位数比", () => {
    const hist = calm(t0, 60, 0, 3);
    const r = run(hist, [
      { minuteMs: t0, participants: 0, affected: 55 },
      { minuteMs: t0 + M, participants: 0, affected: 60 },
    ]);
    expect(r[1]!.event).toBe("OPEN");
    expect(r[1]!.decision.mode).toBe("ABSOLUTE");
    expect(r[1]!.decision.rate).toBeNull();
  });

  it("参与人数比投诉人数还少（行为流漏了）：也退回绝对人数", () => {
    const r = run(calm(t0), [{ minuteMs: t0, participants: 10, affected: 60 }]);
    expect(r[0]!.decision.mode).toBe("ABSOLUTE");
  });

  it("活动开始不足 60 分钟：用同类活动的基线", () => {
    const r = run(calm(t0, 5), [
      { minuteMs: t0, participants: 2000, affected: 60 },
      { minuteMs: t0 + M, participants: 2000, affected: 60 },
    ]);
    expect(r[0]!.decision.baseline).toBe(P.defaultBaselinePermille);
    expect(r[0]!.decision.baselineSource).toBe("DEFAULT");
    expect(r[1]!.event).toBe("OPEN");
  });

  it("状态可以序列化往返（存 Redis，换实例接着算）", () => {
    const r = run(calm(t0), [
      { minuteMs: t0, participants: 2000, affected: 60 },
      { minuteMs: t0 + M, participants: 2000, affected: 60 },
    ]);
    expect(JSON.parse(JSON.stringify(r[1]!.state))).toEqual(r[1]!.state);
  });
});
