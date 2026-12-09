import { describe, expect, it } from "vitest";
import { type ConsumerLoopDeps, runConsumerLoop } from "../src/consumer-loop.js";
import type { ExecOutcome } from "../src/executor.js";
import { type QueueMessage, RUN_STREAM } from "../src/queue.js";

// 消费循环（design.md §断点恢复：优雅退出）：正在退出的 worker 读到消息不能再去抢租约

const msg = (runId: string): QueueMessage => ({ id: `${runId}-0`, runId, traceparent: undefined, stream: RUN_STREAM });

// 假队列：按顺序吐消息，吐完就把 draining 置真让循环结束；记录每个依赖被调用的顺序
function harness(opts: { messages: QueueMessage[]; outcome?: ExecOutcome; drainOnRead?: boolean; drainOnExecute?: boolean }) {
  const calls: string[] = [];
  let draining = false;
  const pending = [...opts.messages];
  const deps: ConsumerLoopDeps = {
    next: async () => {
      const m = pending.shift() ?? null;
      // 模拟"阻塞读队列期间收到了退出信号"
      if (opts.drainOnRead || !m) draining = true;
      return m;
    },
    ack: async (m) => void calls.push(`ack:${m.runId}`),
    requeue: async (m) => void calls.push(`requeue:${m.runId}`),
    markEnqueued: async (runId) => void calls.push(`mark:${runId}`),
    execute: async (m) => {
      calls.push(`execute:${m.runId}`);
      if (opts.drainOnExecute) draining = true;
      return opts.outcome ?? "DONE";
    },
    onFinished: async (runId) => void calls.push(`finished:${runId}`),
    isDraining: () => draining,
    log: () => undefined,
  };
  return { deps, calls };
}

describe("worker 消费循环", () => {
  it("正在退出时读到消息：直接放回队列，不执行、不抢租约，循环结束", async () => {
    const h = harness({ messages: [msg("r1"), msg("r2")], drainOnRead: true });
    await runConsumerLoop(h.deps);
    expect(h.calls).toEqual(["requeue:r1", "ack:r1"]);
  });

  it("没在退出：照常执行，跑完的 run 回写组结论、不重新入队", async () => {
    const h = harness({ messages: [msg("r1")], outcome: "DONE" });
    await runConsumerLoop(h.deps);
    expect(h.calls).toEqual(["mark:r1", "execute:r1", "ack:r1", "finished:r1"]);
  });

  it("执行中收到退出信号（DRAINED）：确认后重新入队，交给别的 worker", async () => {
    const h = harness({ messages: [msg("r1"), msg("r2")], outcome: "DRAINED", drainOnExecute: true });
    await runConsumerLoop(h.deps);
    expect(h.calls).toEqual(["mark:r1", "execute:r1", "ack:r1", "requeue:r1"]);
  });

  it("执行抛错按 RETRY 处理：重新入队，循环继续", async () => {
    const h = harness({ messages: [msg("r1")] });
    h.deps.execute = async (m) => {
      h.calls.push(`execute:${m.runId}`);
      throw new Error("boom");
    };
    await runConsumerLoop(h.deps);
    expect(h.calls).toEqual(["mark:r1", "execute:r1", "ack:r1", "requeue:r1"]);
  });

  it("退出时放回队列失败：不确认这条消息，留给 reaper 补投", async () => {
    const h = harness({ messages: [msg("r1")], drainOnRead: true });
    h.deps.requeue = async () => {
      throw new Error("redis down");
    };
    await runConsumerLoop(h.deps);
    expect(h.calls).toEqual([]);
  });
});
