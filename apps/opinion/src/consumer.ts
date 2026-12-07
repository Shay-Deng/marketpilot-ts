import { type OpinionClassification, OpinionTextIn } from "@marketpilot/contracts";
import type { OpinionClassifier, OpinionRepo } from "@marketpilot/opinion";
import type { OpinionStore } from "./store.js";

// 文本流消费者（design §Agent③ 两路输入之文本流）：Redis Stream mp:text，消费组 opinion
//   一批读进来 → 三级分类（一批只调一次向量、长尾一批调一次模型）→ 落库（同一条重投不重复插）→ 计数 → 确认
//   至少一次：确认前崩了会重投；去重人数用 HyperLogLog，重投不多算；文本条数只给第一次入库的加
//   坏消息（不合契约）直接确认丢掉，记坏消息数；分类出错不丢：不确认，等重投

export interface TextSource {
  read(count: number): Promise<{ id: string; data: string }[]>;
  ack(ids: string[]): Promise<void>;
}

export interface ConsumerDeps {
  source: TextSource;
  classifier: Pick<OpinionClassifier, "classify">;
  repo: Pick<OpinionRepo, "insertTexts">;
  store: OpinionStore;
  batchSize?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class TextConsumer {
  private readonly d: ConsumerDeps;
  private stopped = false;
  readonly stats = { messages: 0, bad: 0, texts: 0, levels: {} as Record<string, number>, failures: 0, lastBatchAt: Date.now(), lastBatchMs: 0, suspicious: 0 };
  constructor(d: ConsumerDeps) {
    this.d = d;
  }

  stop(): void {
    this.stopped = true;
  }

  async pollOnce(): Promise<number> {
    const msgs = await this.d.source.read(this.d.batchSize ?? 50);
    this.stats.lastBatchAt = Date.now();
    if (!msgs.length) return 0;
    this.stats.messages += msgs.length;
    const good: { id: string; t: OpinionTextIn }[] = [];
    const bad: string[] = [];
    for (const m of msgs) {
      let parsed: ReturnType<typeof OpinionTextIn.safeParse> | null;
      try {
        parsed = OpinionTextIn.safeParse(JSON.parse(m.data));
      } catch {
        parsed = null;
      }
      if (parsed?.success) good.push({ id: m.id, t: parsed.data });
      else bad.push(m.id);
    }
    if (bad.length) {
      this.stats.bad += bad.length;
      this.d.log?.("文本流里有不合契约的消息，丢弃", { n: bad.length });
      await this.d.source.ack(bad);
    }
    if (!good.length) return msgs.length;
    const started = Date.now();
    try {
      const cls: OpinionClassification[] = await this.d.classifier.classify(good.map((g) => g.t.text));
      const fresh = await this.d.repo.insertTexts(good.map((g, i) => ({ t: g.t, c: cls[i]! })));
      await this.d.store.record(
        good.flatMap((g, i) => {
          const c = cls[i]!;
          return c.label ? [{ activityId: g.t.activityId, label: c.label, userId: g.t.userId, atMs: Date.parse(g.t.at), fresh: fresh.has(g.t.textId), level: c.level }] : [];
        }),
      );
      for (const [i, c] of cls.entries()) {
        if (!fresh.has(good[i]!.t.textId)) continue;
        this.stats.texts++;
        this.stats.levels[c.level] = (this.stats.levels[c.level] ?? 0) + 1;
        if (c.suspicious) this.stats.suspicious++;
      }
      await this.d.source.ack(good.map((g) => g.id));
      this.stats.lastBatchMs = Date.now() - started;
    } catch (err) {
      this.stats.failures++;
      this.d.log?.("文本批处理失败，等重投", { err: err instanceof Error ? err.message : String(err), n: good.length });
    }
    return msgs.length;
  }

  async run(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.pollOnce();
      } catch (err) {
        this.stats.failures++;
        this.d.log?.("读文本流失败", { err: err instanceof Error ? err.message : String(err) });
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
}
