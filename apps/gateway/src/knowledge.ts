import { KNOWLEDGE_SOURCES, KnowledgeSource, RcaReport } from "@marketpilot/contracts";
import type { KnowledgeRuntime, RunRepo } from "@marketpilot/worker";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";

// 知识库的员工接口（plan-phase2.md M14）：都不在 /raffle 下，普通用户权限会被 onRequest 挡成 403
//   GET  /kb/status          各知识源当前生效的段落数、向量模型
//   GET  /kb/search          排查台里直接查知识库（员工范围，含代码摘要）
//   POST /kb/reindex         立即重新入库（故障码、配置字典、所有活动规则）
//   POST /runs/:id/confirm   员工确认结案：报告进知识库（历史结案），只收已结束的 RCA run
//   GET  /runs/:id/confirm   这份报告确认过没有

const SearchQuery = z.object({
  q: z.string().trim().min(2).max(300),
  activityId: z
    .string()
    .regex(/^\d{1,19}$/)
    .optional(),
  at: z.iso.datetime().optional(),
  source: KnowledgeSource.optional(),
  topK: z.coerce.number().int().min(1).max(10).default(5),
});

const ConfirmBody = z.object({
  confirmedBy: z.string().trim().min(1).max(32).default("staff"),
  note: z.string().trim().max(300).optional(),
});

export function registerKnowledge(
  app: FastifyInstance,
  d: {
    pool: pg.Pool;
    runs: RunRepo;
    knowledge: KnowledgeRuntime | null;
    fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => FastifyReply;
    rateLimited: (req: FastifyRequest, reply: FastifyReply, bucket: string) => Promise<boolean>;
  },
): void {
  app.get("/kb/status", async () => {
    if (!d.knowledge) return { enabled: false };
    const r = await d.pool.query<{ source: string; n: string; docs: string; updated: Date | null; embed_model: string | null }>(
      `SELECT source, count(*) AS n, count(DISTINCT doc_key) AS docs, max(created_at) AS updated, max(embed_model) AS embed_model
       FROM knowledge_chunk WHERE valid_to IS NULL GROUP BY source`,
    );
    const history = await d.pool.query<{ n: string }>("SELECT count(*) AS n FROM knowledge_chunk WHERE valid_to IS NOT NULL");
    const bySource = Object.fromEntries(
      KNOWLEDGE_SOURCES.map((s) => {
        const row = r.rows.find((x) => x.source === s);
        return [s, { chunks: Number(row?.n ?? 0), docs: Number(row?.docs ?? 0), updatedAt: row?.updated?.toISOString() ?? null }];
      }),
    );
    return { enabled: true, mode: d.knowledge.mode, embedModel: r.rows.find((x) => x.embed_model)?.embed_model ?? null, sources: bySource, retiredChunks: Number(history.rows[0]?.n ?? 0) };
  });

  app.get("/kb/search", async (req, reply) => {
    if (!d.knowledge) return d.fail(reply, 503, "没有启用知识库");
    const q = SearchQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    // 不限流：只有员工能调，一次检索只花一次向量 + 一次精排（召回评测一轮要调几十次）
    const { q: query, source, ...rest } = q.data;
    return d.knowledge.port.search({ query, ...rest, ...(source ? { sources: [source] } : {}) }, "STAFF");
  });

  app.post("/kb/reindex", async (req, reply) => {
    if (!d.knowledge) return d.fail(reply, 503, "没有启用知识库");
    if (await d.rateLimited(req, reply, "kb-reindex")) return reply;
    return d.knowledge.bootstrap();
  });

  app.post<{ Params: { id: string } }>("/runs/:id/confirm", async (req, reply) => {
    if (!d.knowledge) return d.fail(reply, 503, "没有启用知识库");
    const body = ConfirmBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const run = await d.runs.get(req.params.id);
    if (!run) return d.fail(reply, 404, "run 不存在");
    if (run.agent !== "rca" || run.status !== "DONE") return d.fail(reply, 409, "只能确认已经结束的排查报告");
    const report = RcaReport.safeParse(run.report);
    if (!report.success) return d.fail(reply, 409, "这个 run 没有可确认的报告");
    // 仿真数据集上的演练不进知识库：知识库只收真实底座上的结案
    if (run.datasetId) return d.fail(reply, 409, "仿真数据集的演练不进知识库");
    const ins = await d.pool.query<{ at: Date }>(
      "INSERT INTO case_confirmation (run_id, confirmed_by, note) VALUES ($1, $2, $3) ON CONFLICT (run_id) DO NOTHING RETURNING at",
      [run.runId, body.data.confirmedBy, body.data.note ?? null],
    );
    if (!ins.rows[0]) {
      const cur = await d.pool.query("SELECT confirmed_by, note, chunk_id, at FROM case_confirmation WHERE run_id = $1", [run.runId]);
      return { confirmed: true, already: true, ...cur.rows[0] };
    }
    const text = run.input.ticketText;
    const chunkId = await d.knowledge.ingestCase(
      {
        runId: run.runId,
        claim: text.includes("反馈：") ? text.slice(text.indexOf("反馈：") + 3) : text,
        report: report.data,
        confirmedBy: body.data.confirmedBy,
        ...(body.data.note ? { note: body.data.note } : {}),
      },
      ins.rows[0].at,
    );
    await d.pool.query("UPDATE case_confirmation SET chunk_id = $2 WHERE run_id = $1", [run.runId, chunkId]);
    return { confirmed: true, already: false, chunkId, at: ins.rows[0].at.toISOString() };
  });

  app.get<{ Params: { id: string } }>("/runs/:id/confirm", async (req) => {
    const r = await d.pool.query<{ confirmed_by: string; note: string | null; chunk_id: string | null; at: Date }>(
      "SELECT confirmed_by, note, chunk_id, at FROM case_confirmation WHERE run_id = $1",
      [req.params.id],
    );
    const row = r.rows[0];
    return row ? { confirmed: true, confirmedBy: row.confirmed_by, note: row.note, chunkId: row.chunk_id, at: row.at.toISOString() } : { confirmed: false };
  });
}
