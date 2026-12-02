import { z } from "zod";
import { Id, IsoDateTime } from "./common.js";
import { StageId } from "./stage.js";

// 证据等级（design.md §证据分级与输出契约）
// L1 背景信息 / L2 单点异常 / L3 多源关联 / L4 直接因果
export const EvidenceLevel = z.literal([1, 2, 3, 4]);
export type EvidenceLevel = z.infer<typeof EvidenceLevel>;

// 证据 id 格式：ev_ 开头，便于在模型输出里用正则识别
export const EvidenceId = z.string().regex(/^ev_[A-Za-z0-9_-]{4,64}$/, "evidenceId 格式应为 ev_xxx");
export type EvidenceId = z.infer<typeof EvidenceId>;

export const Evidence = z
  .object({
    evidenceId: EvidenceId,
    runId: Id,
    // 产生它的工具（name@version）或算子名
    source: z.string().min(1),
    // 等级由工具或算子在入库时标注，模型不能改
    level: EvidenceLevel,
    stage: StageId.nullable(),
    // 内容哈希，用于去重和防篡改
    contentHash: z.string().min(8),
    summary: z.string().min(1),
    // 小结果直接存 payload；大结果卸载后只留 resultRef
    payload: z.unknown().optional(),
    resultRef: z.string().min(1).optional(),
    createdAt: IsoDateTime,
  })
  .refine((e) => e.payload !== undefined || e.resultRef !== undefined, {
    message: "payload 和 resultRef 至少要有一个",
  });
export type Evidence = z.infer<typeof Evidence>;
