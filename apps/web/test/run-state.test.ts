import type { RunEvent } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { emptyRun, reduceRun } from "../src/run-state";

const at = "2026-12-02T00:00:00.000Z";
const events: RunEvent[] = [
  { runId: "r", seq: 1, at, type: "run.started", payload: { agent: "rca", traceId: "t1" } },
  { runId: "r", seq: 2, at, type: "step.started", payload: { step: "gatherBaseline", title: "基础取证" } },
  { runId: "r", seq: 3, at, type: "tool.called", payload: { callId: "c1", tool: "getAwardTask@v1", args: {} } },
  { runId: "r", seq: 4, at, type: "tool.result", payload: { callId: "c1", tool: "getAwardTask@v1", ok: true, evidenceIds: ["ev_1234"], summary: "ok", durationMs: 3 } },
  { runId: "r", seq: 5, at, type: "message.delta", payload: { text: "假设" } },
];

describe("SSE 事件折叠", () => {
  it("步骤、工具调用、思考按顺序折叠", () => {
    const v = events.reduce(reduceRun, emptyRun());
    expect(v.traceId).toBe("t1");
    expect(v.steps).toHaveLength(1);
    expect(v.steps[0]!.tools[0]).toMatchObject({ status: "ok", evidenceIds: ["ev_1234"] });
    expect(v.steps[0]!.notes).toBe("假设");
  });

  it("重连后重复收到的事件按 seq 丢弃", () => {
    const once = events.reduce(reduceRun, emptyRun());
    const twice = [...events, ...events.slice(2)].reduce(reduceRun, emptyRun());
    expect(twice).toEqual(once);
  });
});
