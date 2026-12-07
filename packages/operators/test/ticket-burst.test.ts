import { describe, expect, it } from "vitest";
import { decideTicketBurst, DEFAULT_TICKET_BURST, stepTicketBurst, type TicketBurstState } from "../src/index.js";

// 工单突发（design §工作流③ 计数与突发）：
//   10 分钟滑动窗口的去重投诉人数，同时满足"超过基线 3 倍"和"≥ 50 人"才算突发，连续 2 次满足才告警
//   基线 = 过去 60 分钟里各个 10 分钟窗口去重人数的中位数；数据不足 60 分钟时只看绝对人数
//   只用绝对人数（影响率的分母来自行为流，已下架）
const P = DEFAULT_TICKET_BURST;
const calm = (n = 60, v = 4) => Array.from({ length: n }, () => v);

describe("decideTicketBurst", () => {
  it("超过基线 3 倍且 ≥ 50 人：突发", () => {
    const d = decideTicketBurst({ current: 60, history: calm(), coveredMinutes: 120 }, P);
    expect(d.burst).toBe(true);
    expect(d.baseline).toBe(4);
  });

  it("人数不到 50：不是突发，哪怕是基线的很多倍", () => {
    const d = decideTicketBurst({ current: 40, history: calm(60, 1), coveredMinutes: 120 }, P);
    expect(d.burst).toBe(false);
    expect(d.reason).toContain("< 50");
  });

  it("人数够但没超过基线 3 倍：不是突发（大促时投诉跟着参与量一起涨）", () => {
    const d = decideTicketBurst({ current: 120, history: calm(60, 45), coveredMinutes: 120 }, P);
    expect(d.burst).toBe(false);
    expect(d.reason).toContain("3 倍");
  });

  it("基线取中位数：事件本身的几分钟拉不动它", () => {
    const history = [...calm(55, 4), 80, 90, 100, 110, 120];
    const d = decideTicketBurst({ current: 130, history, coveredMinutes: 120 }, P);
    expect(d.baseline).toBe(4);
    expect(d.burst).toBe(true);
  });

  it("数据不足 60 分钟：只看绝对人数，基线记为 null", () => {
    const d = decideTicketBurst({ current: 55, history: calm(20, 50), coveredMinutes: 25 }, P);
    expect(d.baseline).toBeNull();
    expect(d.burst).toBe(true);
    expect(decideTicketBurst({ current: 49, history: [], coveredMinutes: 5 }, P).burst).toBe(false);
  });

  it("基线为 0 时只看绝对人数", () => {
    expect(decideTicketBurst({ current: 50, history: calm(60, 0), coveredMinutes: 90 }, P).burst).toBe(true);
  });
});

describe("stepTicketBurst", () => {
  const empty: TicketBurstState = { streak: 0, alerted: false };

  it("连续 2 次满足才告警，告警只发一次", () => {
    const a = stepTicketBurst(empty, true, P);
    expect(a.alert).toBe(false);
    const b = stepTicketBurst(a.state, true, P);
    expect(b.alert).toBe(true);
    const c = stepTicketBurst(b.state, true, P);
    expect(c.alert).toBe(false);
    expect(c.state.alerted).toBe(true);
  });

  it("中间断了一次要重新数", () => {
    const a = stepTicketBurst(empty, true, P);
    const b = stepTicketBurst(a.state, false, P);
    expect(b.state.streak).toBe(0);
    expect(stepTicketBurst(b.state, true, P).alert).toBe(false);
  });
});
