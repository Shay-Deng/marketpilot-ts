import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";

// 知识检索（design.md §知识检索；plan-phase2.md M14）
// 静态知识走检索，实时状态只走读端口工具，不进知识库

// 知识源：按文档类型切分（design.md §知识源与切分）
export const KNOWLEDGE_SOURCES = [
  // 活动规则：按条款切，一条一段；奖品表整表一段
  "ACTIVITY_RULE",
  // 配置字典 / 表结构：一张表一段
  "CONFIG_DICT",
  // 错误码 / 故障码：一个码一段，码本身走精确匹配
  "ERROR_CODE",
  // 员工确认过的结案报告：一案一段
  "CASE_REPORT",
  // 底座代码：方法级摘要和原文分开索引（只存私有服务器的库，只有员工能查到）
  "CODE_SUMMARY",
  "CODE_SOURCE",
] as const;
export const KnowledgeSource = z.enum(KNOWLEDGE_SOURCES);
export type KnowledgeSource = z.infer<typeof KnowledgeSource>;

// 可见范围：PUBLIC 能出现在给用户的答复里（只有活动规则）；STAFF 只给员工和 RCA
export const KnowledgeVisibility = z.enum(["PUBLIC", "STAFF"]);
export type KnowledgeVisibility = z.infer<typeof KnowledgeVisibility>;

// 知识段落 id：kb_ + 内容哈希，内容变了 id 就变；同一段落跨版本不变的是 anchor
export const ChunkId = z.string().regex(/^kb_[a-f0-9]{8,64}$/, "chunkId 格式应为 kb_xxx");
export type ChunkId = z.infer<typeof ChunkId>;

export const SearchKnowledgeInput = z.object({
  query: z.string().trim().min(2).max(300),
  // 只查这场活动的规则（其他知识源不按活动过滤）
  activityId: Id.optional(),
  // 事件发生时间：按它选当时生效的版本；不给就取当前版本
  at: IsoDateTime.optional(),
  sources: z.array(KnowledgeSource).min(1).max(KNOWLEDGE_SOURCES.length).optional(),
  topK: z.number().int().min(1).max(10).default(5),
});
export type SearchKnowledgeInput = z.input<typeof SearchKnowledgeInput>;
export type SearchKnowledgeQuery = z.output<typeof SearchKnowledgeInput>;

export const KnowledgeHit = z.object({
  chunkId: ChunkId,
  source: KnowledgeSource,
  // 同一段落跨版本的稳定标识，例如 rule:100301:c3、code:S7/AWARD_TASK_STUCK
  anchor: z.string().min(1).max(200),
  title: z.string(),
  content: z.string(),
  version: z.string(),
  validFrom: IsoDateTime,
  // 各路召回里的名次（从 1 开始），没进这一路为 null
  ranks: z.object({ exact: z.number().int().nullable(), keyword: z.number().int().nullable(), vector: z.number().int().nullable() }),
  // 最终分：精排分（精排降级时为 RRF 分）
  score: z.number(),
});
export type KnowledgeHit = z.infer<typeof KnowledgeHit>;

export const SearchKnowledgeResult = z.object({
  dataAsOf: IsoDateTime,
  // 改写后的查询（规范说法 + 抽出的实体），方便核对召回为什么命中
  rewritten: z.string(),
  entities: z.array(z.string()),
  hits: z.array(KnowledgeHit),
  // 降级了哪一步：向量召回失败只走关键词，精排失败按 RRF 顺序
  degraded: z.array(z.enum(["VECTOR", "RERANK"])),
});
export type SearchKnowledgeResult = z.infer<typeof SearchKnowledgeResult>;

// 检索端口：调用方给出可见范围，实现方保证 PUBLIC 范围只返回 PUBLIC 段落
export interface KnowledgePort {
  search(input: SearchKnowledgeInput, scope: KnowledgeVisibility, signal?: AbortSignal): Promise<SearchKnowledgeResult>;
}

// "规则看不懂"类反馈的答复（faq run 的报告）
export const FaqCitation = z.object({ chunkId: ChunkId, anchor: z.string(), title: z.string(), version: z.string() });
export type FaqCitation = z.infer<typeof FaqCitation>;

export const FaqReport = z.object({
  kind: z.literal("FAQ"),
  question: z.string(),
  activityId: Id,
  // 给用户的答复：模型生成并通过引用校验的，或者校验不过时由代码按条款原文拼的
  answer: z.string(),
  citations: z.array(FaqCitation),
  // MODEL：模型答复通过了校验；FALLBACK：校验没过或模型失败，用条款原文；NO_MATCH：没检索到条款，转人工
  mode: z.enum(["MODEL", "FALLBACK", "NO_MATCH"]),
  // 校验没过的原因（只给员工看）
  issues: z.array(z.string()),
  retrieved: z.array(z.object({ chunkId: ChunkId, anchor: z.string(), title: z.string(), score: z.number() })),
  degraded: z.array(z.string()),
});
export type FaqReport = z.infer<typeof FaqReport>;
