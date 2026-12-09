import type { ExecOutcome } from "./executor.js";
import type { QueueMessage } from "./queue.js";

// worker 的消费循环（design.md §断点恢复：优雅退出）。从 main.ts 抽出来，队列和执行都由调用方注入，方便单测

export interface ConsumerLoopDeps {
  // 阻塞读一条消息；超时返回 null
  next(): Promise<QueueMessage | null>;
  ack(msg: QueueMessage): Promise<void>;
  // 按原来的优先级放回队列，并更新入队时间
  requeue(msg: QueueMessage): Promise<void>;
  markEnqueued(runId: string): Promise<void>;
  // 抢租约并执行；抛错由循环按 RETRY 处理
  execute(msg: QueueMessage): Promise<ExecOutcome>;
  // run 结束后的回写（工单归并的组结论）
  onFinished(runId: string): Promise<void>;
  isDraining(): boolean;
  log(msg: string, extra?: Record<string, unknown>): void;
  // 读队列失败后等多久再读，默认 1 秒
  readRetryMs?: number;
}

export async function runConsumerLoop(d: ConsumerLoopDeps): Promise<void> {
  while (!d.isDraining()) {
    let msg: QueueMessage | null;
    try {
      msg = await d.next();
    } catch (err) {
      if (d.isDraining()) break;
      d.log("读队列失败", { err: String(err) });
      await new Promise((r) => setTimeout(r, d.readRetryMs ?? 1000));
      continue;
    }
    if (!msg) continue;
    // 阻塞读队列期间可能已经收到退出信号：这时读到的消息直接放回队列，不去抢租约。
    // 否则每抢一次 fence 加一，抢到又马上让出（线上验收见过同一个退出中的 worker 连抢 3 次，fence 1 → 5）
    if (d.isDraining()) {
      try {
        // 先放回再确认：放回失败就不确认，这个 run 由 reaper 从数据库补投
        await d.requeue(msg);
        await d.ack(msg);
      } catch (err) {
        d.log("退出时放回队列失败，留给 reaper 补投", { runId: msg.runId, err: String(err) });
      }
      break;
    }
    const cur = msg;
    await d.markEnqueued(cur.runId).catch(() => undefined);
    const outcome = await d.execute(cur).catch((err: unknown) => {
      d.log("执行 run 失败", { runId: cur.runId, err: String(err) });
      return "RETRY" as const;
    });
    await d.ack(cur);
    // 工单归并的代表 run 结束：结论挂到组上，组员进核对
    if (outcome === "DONE" || outcome === "FAILED" || outcome === "CANCELLED") {
      await d.onFinished(cur.runId).catch((err: unknown) => d.log("组结论回写失败", { runId: cur.runId, err: String(err) }));
    }
    if (outcome === "DRAINED" || outcome === "RETRY") {
      await d.requeue(cur);
    }
  }
}
