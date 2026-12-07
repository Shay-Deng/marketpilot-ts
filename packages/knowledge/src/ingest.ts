import type { KnowledgeSource } from "@marketpilot/contracts";
import type { Ontology } from "@marketpilot/operators";
import { type ConfirmedCase, caseReportChunk } from "./chunk/case-report.js";
import { ontologyCodeChunks } from "./chunk/codes.js";
import { codeSourceChunk, codeSummaryChunk, enumCodeChunks, type JavaMethod, javaMethods, shortPath } from "./chunk/java.js";
import { ActivityRulesSource, activityRuleChunks } from "./chunk/rules.js";
import { SchemaSource, schemaDictChunks } from "./chunk/schema-dict.js";
import type { Embedder } from "./embed.js";
import type { KnowledgeStore, UpsertResult } from "./store.js";
import { type ChunkDraft, sha, versionOf } from "./types.js";

// 入库（design.md §增量更新）：
//   活动规则：改规则生成新版本段落，旧版本标记失效但保留（用户投诉上周的活动，就按上周的规则回答）
//   代码：只对变更的方法重新生成摘要（摘要按方法原文的哈希缓存），按文件出新版本
// 第一次入库的版本从什么时候生效：活动规则取活动开始时间；其他知识源没有历史，按"一直有效"处理

// 没有历史的知识源，第一个版本的生效时间
export const SINCE_EVER = new Date("2000-01-01T00:00:00Z");

// 读 agent-adapter 的 JSON（组合根注入：带令牌、带超时）
export type FetchJson = (path: string) => Promise<unknown>;

// 方法摘要缓存：键是方法原文的哈希 + 模型名
export interface SummaryCache {
  get(key: string): Promise<string | null>;
  put(key: string, summary: string): Promise<void>;
}

// 一批方法 → 每个方法一句摘要（组合根用对话模型实现）
export type Summarize = (methods: JavaMethod[]) => Promise<string[]>;

export interface IngestStats {
  docs: number;
  changed: number;
  chunks: number;
  embedded: number;
  retired: number;
}

const empty = (): IngestStats => ({ docs: 0, changed: 0, chunks: 0, embedded: 0, retired: 0 });

export class KnowledgeIngest {
  private readonly store: KnowledgeStore;
  private readonly embedder: Embedder;
  private readonly now: () => Date;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(o: { store: KnowledgeStore; embedder: Embedder; now?: () => Date; log?: (msg: string, extra?: Record<string, unknown>) => void }) {
    this.store = o.store;
    this.embedder = o.embedder;
    this.now = o.now ?? (() => new Date());
    this.log = o.log ?? (() => undefined);
  }

  // 写入一份文档：版本号是内容哈希；第一次用 firstValidFrom，之后的新版本从 changedAt（缺省为现在）生效
  async document(docKey: string, source: KnowledgeSource, chunks: ChunkDraft[], firstValidFrom: Date, changedAt?: Date): Promise<UpsertResult> {
    const version = versionOf(chunks);
    const cur = await this.store.currentVersion(docKey);
    let validFrom = firstValidFrom;
    if (cur) {
      const at = changedAt ?? this.now();
      // 新版本的生效时间必须晚于当前版本，否则时间区间会倒挂
      validFrom = at > cur.validFrom ? at : new Date(cur.validFrom.getTime() + 1);
    }
    return this.store.upsert({ docKey, source, version, validFrom, chunks }, (t) => this.embedder.embed(t), this.embedder.model);
  }

  private add(s: IngestStats, r: UpsertResult): void {
    s.docs++;
    if (r.changed) s.changed++;
    s.chunks += r.chunks;
    s.embedded += r.embedded;
  }

  // 一场活动的规则
  async activityRules(fetchJson: FetchJson, activityId: string): Promise<UpsertResult & { activityId: string }> {
    const src = ActivityRulesSource.parse(await fetchJson(`/agent/v1/kb/activity-rules/${encodeURIComponent(activityId)}`));
    const begin = new Date(src.beginAt);
    const now = this.now();
    const changed = src.configUpdatedAt ? new Date(src.configUpdatedAt) : undefined;
    const r = await this.document(`rules:${activityId}`, "ACTIVITY_RULE", activityRuleChunks(src), begin < now ? begin : now, changed && changed <= now ? changed : undefined);
    if (r.changed) this.log("活动规则入库", { activityId, version: r.version, chunks: r.chunks });
    return { ...r, activityId };
  }

  // 所有活动的规则；底座里已经没有的活动，规则失效
  async allActivityRules(fetchJson: FetchJson): Promise<IngestStats> {
    const s = empty();
    const { activityIds } = (await fetchJson("/agent/v1/kb/activities")) as { activityIds: string[] };
    for (const id of activityIds) this.add(s, await this.activityRules(fetchJson, id));
    const live = new Set(activityIds.map((id) => `rules:${id}`));
    for (const doc of await this.store.currentDocs("rules:")) {
      if (!live.has(doc) && (await this.store.retire(doc, this.now()))) s.retired++;
    }
    return s;
  }

  // 配置字典：一张表一份文档
  async schemaDict(fetchJson: FetchJson): Promise<IngestStats> {
    const s = empty();
    const src = SchemaSource.parse(await fetchJson("/agent/v1/kb/schema"));
    for (const c of schemaDictChunks(src)) this.add(s, await this.document(`dict:${c.anchor}`, "CONFIG_DICT", [c], SINCE_EVER));
    return s;
  }

  // 故障码 / 预期结果码：一个码一份文档
  async ontologyCodes(o: Ontology, actions?: (code: string) => string[]): Promise<IngestStats> {
    const s = empty();
    for (const c of ontologyCodeChunks(o, actions)) this.add(s, await this.document(`codes:${c.anchor}`, "ERROR_CODE", [c], SINCE_EVER));
    return s;
  }

  // 员工确认过的结案报告：一案一份文档，从确认时刻起生效
  async confirmedCase(c: ConfirmedCase, confirmedAt: Date): Promise<UpsertResult> {
    return this.document(`case:${c.runId}`, "CASE_REPORT", [caseReportChunk(c)], confirmedAt, confirmedAt);
  }

  // 底座代码（plan-phase2.md D6：只存私有服务器的库）：files 是 [相对路径, 源码]；一个文件一份文档
  async javaCode(files: [string, string][], codeVersion: string, summarize: Summarize, cache: SummaryCache, summaryModel: string): Promise<IngestStats & { summarized: number; errorCodes: number }> {
    const s = { ...empty(), summarized: 0, errorCodes: 0 };
    const live = new Set<string>();
    for (const [file, text] of files) {
      const methods = javaMethods(file, text);
      const enumCodes = enumCodeChunks(file, text, codeVersion);
      if (!methods.length && !enumCodes.length) continue;
      const docKey = `java:${shortPath(file)}`;
      live.add(docKey);

      // 摘要：缓存里没有的才调模型，一批最多 8 个方法
      const keys = methods.map((m) => `${sha(m.source, 32)}:${summaryModel}`);
      const summaries = await Promise.all(keys.map((k) => cache.get(k)));
      const missing = methods.map((m, i) => ({ m, i })).filter((x) => summaries[x.i] === null);
      for (let b = 0; b < missing.length; b += 8) {
        const batch = missing.slice(b, b + 8);
        const out = await summarize(batch.map((x) => x.m));
        for (let j = 0; j < batch.length; j++) {
          const text = out[j]?.trim();
          if (!text) continue;
          summaries[batch[j]!.i] = text;
          await cache.put(keys[batch[j]!.i]!, text);
          s.summarized++;
        }
      }

      // 同名重载加序号
      const seen = new Map<string, number>();
      const chunks: ChunkDraft[] = [];
      methods.forEach((m, i) => {
        const k = `${m.className}#${m.methodName}`;
        const n = seen.get(k) ?? 0;
        seen.set(k, n + 1);
        if (summaries[i]) chunks.push(codeSummaryChunk(m, summaries[i], codeVersion, n));
        chunks.push(codeSourceChunk(m, codeVersion, n));
      });
      chunks.push(...enumCodes);
      s.errorCodes += enumCodes.length;
      this.add(s, await this.document(docKey, "CODE_SUMMARY", chunks, SINCE_EVER));
    }
    // 删掉的文件
    for (const doc of await this.store.currentDocs("java:")) {
      if (!live.has(doc) && (await this.store.retire(doc, this.now()))) s.retired++;
    }
    return s;
  }
}
