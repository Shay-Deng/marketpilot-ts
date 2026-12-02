import { RUN_EVENT_CHANNEL } from "@marketpilot/worker";
import pg from "pg";

// 事件订阅中心：一条 LISTEN 连接收 worker 的 NOTIFY（payload = runId:seq），按 runId 分发给 SSE 连接。
// NOTIFY 只是"有新事件"的提示，事件本身从 run_event 表读，所以丢一次通知也不会丢事件

export class EventHub {
  private client: pg.Client | null = null;
  private readonly subs = new Map<string, Set<() => void>>();
  private stopped = false;
  private readonly connectionString: string;

  constructor(connectionString: string) {
    this.connectionString = connectionString;
  }

  async start(): Promise<void> {
    const client = new pg.Client({ connectionString: this.connectionString });
    client.on("notification", (n) => {
      const runId = (n.payload ?? "").split(":")[0] ?? "";
      for (const fn of this.subs.get(runId) ?? []) fn();
    });
    client.on("error", () => void this.reconnect());
    await client.connect();
    await client.query(`LISTEN ${RUN_EVENT_CHANNEL}`);
    this.client = client;
  }

  private async reconnect(): Promise<void> {
    if (this.stopped) return;
    const old = this.client;
    this.client = null;
    await old?.end().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1000));
    try {
      await this.start();
      // 重连期间可能漏了通知：让所有订阅者各自补拉一次
      for (const set of this.subs.values()) for (const fn of set) fn();
    } catch {
      void this.reconnect();
    }
  }

  subscribe(runId: string, fn: () => void): () => void {
    let set = this.subs.get(runId);
    if (!set) {
      set = new Set();
      this.subs.set(runId, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.subs.delete(runId);
    };
  }

  get connected(): boolean {
    return this.client !== null;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.client?.end().catch(() => undefined);
    this.client = null;
  }
}
