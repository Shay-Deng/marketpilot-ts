import { createHash } from "node:crypto";
import type { KnowledgeSource, KnowledgeVisibility } from "@marketpilot/contracts";

// 切好的段落（入库前）
export interface ChunkDraft {
  source: KnowledgeSource;
  // 跨版本稳定的标识：rule:100301:prizes、code:AWARD_TASK_STUCK、table:strategy_award、case:<runId>、method:<类>#<方法>
  anchor: string;
  title: string;
  content: string;
  visibility: KnowledgeVisibility;
  // 走元数据精确匹配的串（故障码、表名、阶段）
  exactKeys: string[];
  // 只对活动规则有值：按活动过滤
  activityId?: string;
  meta?: Record<string, unknown>;
}

// 一份文档的一个版本：活动规则一场活动一份，配置字典一张表一份，故障码一个码一份……
// 同一 docKey 内容变了就生成新版本，旧版本标记失效但保留（按事件时间选版本）
export interface DocumentDraft {
  docKey: string;
  source: KnowledgeSource;
  version: string;
  // 这个版本从什么时候开始生效；第一次入库时由调用方决定（活动规则取活动开始时间）
  validFrom: Date;
  chunks: ChunkDraft[];
}

export function sha(text: string, n = 16): string {
  return createHash("sha256").update(text).digest("hex").slice(0, n);
}

// 版本号：所有段落内容的哈希
export function versionOf(chunks: ChunkDraft[]): string {
  return `v${sha(chunks.map((c) => `${c.anchor}\n${c.title}\n${c.content}`).join("\n\n"), 12)}`;
}

// 段落 id：kb_ + 哈希。带上生效时间：规则改回旧内容时是新的一段，不会把旧版本的生效区间改掉
export function chunkIdOf(docKey: string, version: string, validFrom: Date, c: ChunkDraft): string {
  return `kb_${sha(`${docKey}|${version}|${validFrom.toISOString()}|${c.anchor}|${c.content}`, 24)}`;
}
