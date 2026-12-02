import type { RunEventDraft } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { CoalescingEmitter } from "../src/coalesce.js";

describe("message.delta 合并", () => {
  it("合并相邻的 delta；遇到其他事件先冲掉缓冲，顺序不变", async () => {
    const out: RunEventDraft[] = [];
    const c = new CoalescingEmitter(async (e) => void out.push(e), 10_000);
    await c.emit({ runId: "r", type: "message.delta", payload: { text: "a" } });
    await c.emit({ runId: "r", type: "message.delta", payload: { text: "b" } });
    await c.emit({ runId: "r", type: "step.started", payload: { step: "x", title: "x" } });
    await c.emit({ runId: "r", type: "message.delta", payload: { text: "c" } });
    await c.flush();
    expect(out.map((e) => (e.type === "message.delta" ? e.payload.text : e.type))).toEqual(["ab", "step.started", "c"]);
  });

  it("到时间自动冲掉", async () => {
    const out: RunEventDraft[] = [];
    const c = new CoalescingEmitter(async (e) => void out.push(e), 20);
    await c.emit({ runId: "r", type: "message.delta", payload: { text: "z" } });
    await new Promise((r) => setTimeout(r, 50));
    expect(out).toHaveLength(1);
  });
});
