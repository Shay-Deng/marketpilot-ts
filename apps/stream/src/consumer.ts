import { Aggregator, type AggregatorDeps, type RedisOp } from "./aggregator.js";
import { type DrawEvent, parseFlatMessage } from "./flat-message.js";

// 消费循环（design §实时行为流水线 5、7、8）：
//   批量拉取（每次最多 500 条，不可见时间 30 秒）→ 解析 → 本地预聚合 → 每秒刷一次 Redis → 刷成功才确认这一批。
//   语义是 at-least-once：进程崩溃时没确认的消息在不可见时间到期后重投，最多重复计数一个批次。
//   解析失败的消息不确认，超过最大重投次数由 Broker 投进死信队列；它不会挡住其他消息。
//   消费延迟超过 30 秒告警，超过 2 分钟降级（只保留计数和风险账号命中）

export interface StreamMessage {
  messageId: string;
  body: Buffer;
  // 生产者（Canal）发出的时间，用来算堆积时间
  bornTimestamp?: Date | undefined;
  deliveryAttempt?: number | undefined;
}

export interface MessageSource<M extends StreamMessage> {
  receive(maxMessageNum: number, invisibleDurationMs: number): Promise<M[]>;
  ack(m: M): Promise<void>;
}

export interface ConsumerOptions {
  batchSize: number;
  invisibleMs: number;
  flushIntervalMs: number;
  // 本地累加的消息超过这么多条就提前刷，避免批次太大、重投时重复太多
  maxPending: number;
  lagWarnMs: number;
  degradeMs: number;
  ackConcurrency: number;
  // 底座时间的时区偏移
  baseOffset: string;
}

export const DEFAULT_CONSUMER_OPTIONS: ConsumerOptions = {
  batchSize: 500,
  invisibleMs: 30_000,
  flushIntervalMs: 1_000,
  maxPending: 20_000,
  lagWarnMs: 30_000,
  degradeMs: 120_000,
  ackConcurrency: 64,
  baseOffset: "+08:00",
};

export interface ConsumerStats {
  messages: number;
  events: number;
  badMessages: number;
  flushes: number;
  flushFailures: number;
  redisCommands: number;
  acked: number;
  ackFailures: number;
  lagMs: number;
  degraded: boolean;
  lastFlushAt: number;
}

export interface Logger {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
}

export class StreamConsumer<M extends StreamMessage> {
  readonly stats: ConsumerStats = {
    messages: 0,
    events: 0,
    badMessages: 0,
    flushes: 0,
    flushFailures: 0,
    redisCommands: 0,
    acked: 0,
    ackFailures: 0,
    lagMs: 0,
    degraded: false,
    lastFlushAt: 0,
  };
  private readonly agg: Aggregator;
  private readonly deps: AggregatorDeps;
  private pending: M[] = [];
  private stopped = false;
  private lastLagWarn = 0;
  private readonly source: MessageSource<M>;
  private readonly write: (ops: readonly RedisOp[]) => Promise<void>;
  private readonly opts: ConsumerOptions;
  private readonly log: Logger;
  private readonly now: () => number;

  constructor(p: {
    source: MessageSource<M>;
    write: (ops: readonly RedisOp[]) => Promise<void>;
    deps: AggregatorDeps;
    options?: Partial<ConsumerOptions>;
    log: Logger;
    now?: () => number;
  }) {
    this.source = p.source;
    this.write = p.write;
    this.agg = new Aggregator(p.deps);
    this.deps = p.deps;
    this.opts = { ...DEFAULT_CONSUMER_OPTIONS, ...p.options };
    this.log = p.log;
    this.now = p.now ?? Date.now;
    this.stats.lastFlushAt = this.now();
  }

  // 拉一批、累加；到了刷新间隔或累加太多就刷一次
  async step(): Promise<void> {
    const msgs = await this.source.receive(this.opts.batchSize, this.opts.invisibleMs);
    const now = this.now();
    let oldestBorn = Number.POSITIVE_INFINITY;
    const parsed: Array<{ m: M; events: DrawEvent[] }> = [];
    for (const m of msgs) {
      this.stats.messages++;
      if (m.bornTimestamp) oldestBorn = Math.min(oldestBorn, m.bornTimestamp.getTime());
      const r = parseFlatMessage(m.body, this.opts.baseOffset);
      if (!r.ok) {
        this.stats.badMessages++;
        this.log.warn("消息解析失败，不确认（重投超过上限进死信队列）", { messageId: m.messageId, attempt: m.deliveryAttempt, error: r.error });
        continue;
      }
      parsed.push({ m, events: r.events });
    }
    if (this.deps.prepare && parsed.length > 0) await this.deps.prepare(new Set(parsed.flatMap((p) => p.events.map((e) => e.activityId))));
    for (const { m, events } of parsed) {
      for (const e of events) this.agg.add(e, this.stats.degraded);
      this.stats.events += events.length;
      this.pending.push(m);
    }
    if (msgs.length > 0 && Number.isFinite(oldestBorn)) this.updateLag(now - oldestBorn, now);
    else if (msgs.length === 0) this.updateLag(0, now);
    // 到了刷新间隔、累加太多，或者这次空轮询（流量低，没必要再攒）就刷
    const idle = msgs.length === 0 && this.pending.length > 0;
    if (idle || now - this.stats.lastFlushAt >= this.opts.flushIntervalMs || this.pending.length >= this.opts.maxPending) await this.flush();
  }

  // 刷 Redis：成功才确认这一批；失败就丢掉本地累加、不确认，等不可见时间到期后重投
  async flush(): Promise<void> {
    const batch = this.pending;
    this.pending = [];
    const ops = this.agg.drain();
    this.stats.lastFlushAt = this.now();
    if (batch.length === 0 && ops.length === 0) return;
    try {
      await this.write(ops);
    } catch (err) {
      this.stats.flushFailures++;
      this.log.warn("刷 Redis 失败，这一批不确认，等重投", { messages: batch.length, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    this.stats.flushes++;
    this.stats.redisCommands += ops.length;
    for (let i = 0; i < batch.length; i += this.opts.ackConcurrency) {
      const chunk = batch.slice(i, i + this.opts.ackConcurrency);
      const res = await Promise.allSettled(chunk.map((m) => this.source.ack(m)));
      for (const r of res) {
        if (r.status === "fulfilled") this.stats.acked++;
        // 确认失败的消息会重投、再计一次：at-least-once 允许的重复
        else this.stats.ackFailures++;
      }
    }
  }

  private updateLag(lagMs: number, now: number): void {
    this.stats.lagMs = Math.max(0, lagMs);
    const degraded = this.stats.lagMs > this.opts.degradeMs;
    if (degraded !== this.stats.degraded) {
      this.stats.degraded = degraded;
      this.log.warn(degraded ? "消费延迟超过 2 分钟，降级：暂停参与人数统计" : "消费延迟恢复，取消降级", { lagMs: this.stats.lagMs });
    }
    if (this.stats.lagMs > this.opts.lagWarnMs && now - this.lastLagWarn > 10_000) {
      this.lastLagWarn = now;
      this.log.warn("消费延迟超过 30 秒", { lagMs: this.stats.lagMs });
    }
  }

  async run(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.step();
      } catch (err) {
        this.log.warn("拉取失败，1 秒后重试", { error: err instanceof Error ? err.message : String(err) });
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    // 退出前把已经累加的刷掉并确认，减少重投
    await this.flush();
  }

  stop(): void {
    this.stopped = true;
  }
}
