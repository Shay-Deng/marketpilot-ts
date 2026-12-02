import type { RunEventDraft } from "@marketpilot/contracts";

// message.delta 每 1 秒合并一次再落库（plan.md M7）：减少 run_event 行数和推送次数。
// 其他事件到来前先把缓冲的文本冲掉，保证顺序不乱

export class CoalescingEmitter {
  private buffer = "";
  private runId = "";
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private readonly sink: (e: RunEventDraft) => Promise<void>;
  private readonly intervalMs: number;

  constructor(sink: (e: RunEventDraft) => Promise<void>, intervalMs = 1000) {
    this.sink = sink;
    this.intervalMs = intervalMs;
  }

  // 所有写入串行化，保证 seq 顺序和调用顺序一致
  private enqueue(fn: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(fn, fn);
    return this.chain;
  }

  emit = (e: RunEventDraft): Promise<void> => {
    if (e.type === "message.delta") {
      this.runId = e.runId;
      this.buffer += e.payload.text;
      if (!this.timer) this.timer = setTimeout(() => void this.flush(), this.intervalMs);
      return Promise.resolve();
    }
    return this.flush().then(() => this.enqueue(() => this.sink(e)));
  };

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.buffer) return this.chain;
    const text = this.buffer;
    this.buffer = "";
    const runId = this.runId;
    return this.enqueue(() => this.sink({ runId, type: "message.delta", payload: { text } }));
  }
}
