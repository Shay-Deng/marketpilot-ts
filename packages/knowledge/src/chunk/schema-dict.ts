import { z } from "zod";
import type { ChunkDraft } from "../types.js";

// 配置字典 / 表结构（design.md §知识源与切分：一张表一段，字段含义和枚举值写全）
// 来源：agent-adapter GET /agent/v1/kb/schema（底座库的表注释、字段注释；分表合并成一张）

export const SchemaSource = z.object({
  tables: z.array(
    z.object({
      table: z.string(),
      sharded: z.boolean(),
      database: z.string(),
      comment: z.string().nullable(),
      columns: z.array(z.object({ name: z.string(), type: z.string(), comment: z.string().nullable(), key: z.string().nullable() })),
    }),
  ),
});
export type SchemaSource = z.infer<typeof SchemaSource>;

// 表名 → 链路阶段（只标和抽奖链路相关的表）
const STAGE_OF: Record<string, string> = {
  raffle_activity_account: "S1",
  raffle_activity_account_day: "S1",
  raffle_activity_account_month: "S1",
  raffle_activity_order: "S1",
  user_raffle_order: "S2",
  strategy_rule: "S3",
  rule_tree: "S4",
  rule_tree_node: "S4",
  rule_tree_node_line: "S4",
  strategy_award: "S5",
  user_award_record: "S6",
  task: "S7",
  user_credit_account: "S8",
  user_credit_order: "S8",
};

export function schemaDictChunks(src: SchemaSource): ChunkDraft[] {
  return src.tables.map((t) => {
    const stage = STAGE_OF[t.table];
    const cols = t.columns.map((c) => `${c.name}（${c.type}${c.key === "PRI" ? "，主键" : c.key === "UNI" ? "，唯一" : ""}）：${c.comment || "无注释"}`);
    return {
      source: "CONFIG_DICT",
      anchor: `table:${t.table}`,
      title: `表 ${t.table}${t.comment ? `（${t.comment}）` : ""}`,
      content:
        `表 ${t.table}${t.comment ? `：${t.comment}` : ""}。所在库：${t.database}${t.sharded ? "，分库分表（按用户 id 路由）" : ""}${stage ? `；对应链路阶段 ${stage}` : ""}。` +
        `字段：${cols.join("；")}。`,
      visibility: "STAFF",
      exactKeys: [t.table, ...(stage ? [stage] : [])],
      meta: { table: t.table, ...(stage ? { stage } : {}) },
    };
  });
}
