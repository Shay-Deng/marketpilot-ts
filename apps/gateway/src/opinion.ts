import { randomBytes } from "node:crypto";
import { OPINION_LABEL_NAMES, OpinionLabel, type OpinionTextIn } from "@marketpilot/contracts";
import type { Embedder } from "@marketpilot/knowledge";
import { buildScenario, INCIDENT_GROUP, INCIDENT_STREAM, MINUTE, minuteOf, OPINION_SCENARIOS, OpinionRepo, opKeys, type SampleStore, TEXT_GROUP, TEXT_STREAM } from "@marketpilot/opinion";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { z } from "zod";

// 舆情快路径的员工接口（plan-phase2.md M15）
//   GET  /opinion/status            最近 60 分钟各级处理量、待人工数、进行中事件、文本流积压、样本库
//   GET  /opinion/texts             最近分类的文本（?pending=1 只看待人工，?scenario= 只看某次剧本）
//   POST /opinion/texts/:id/review  人工复核：改标签，同时进第 2 级样本库（立即生效）
//   GET  /opinion/incidents         突发事件和它触发的 RCA
//   GET  /opinion/series            某 (活动, 标签) 最近 60 分钟的影响人数、参与人数和最近一次判定
//   POST /opinion/inject            文本生成器剧本（O1～O4），按真实时间往文本流里发
//   GET  /opinion/inject            正在跑的剧本

const INJECT_LOCK = "mp:op:inject-lock";

export async function pushText(redis: Redis, t: OpinionTextIn): Promise<void> {
  await redis.xadd(TEXT_STREAM, "MAXLEN", "~", 50_000, "*", "data", JSON.stringify(t));
}

const TextsQuery = z.object({
  pending: z.enum(["1", "0"]).optional(),
  scenario: z.string().max(32).optional(),
  activityId: z.string().regex(/^\d{1,19}$/).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const ReviewBody = z.object({ label: OpinionLabel, reviewedBy: z.string().trim().min(1).max(32).default("staff") });
const SeriesQuery = z.object({ activityId: z.string().regex(/^\d{1,19}$/), label: OpinionLabel });
const InjectBody = z.object({
  scenario: z.enum(OPINION_SCENARIOS.map((s) => s.id) as [string, ...string[]]),
  activityId: z.string().regex(/^\d{1,19}$/).default("100301"),
  seed: z.number().int().min(1).max(1_000_000).optional(),
});

export function registerOpinion(
  app: FastifyInstance,
  d: {
    pool: pg.Pool;
    redis: Redis;
    // 人工复核进样本库要算向量；没配时复核只改标签
    samples: { store: SampleStore; embedder: Embedder } | null;
    fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => FastifyReply;
    rateLimited: (req: FastifyRequest, reply: FastifyReply, bucket: string) => Promise<boolean>;
  },
): void {
  const repo = new OpinionRepo(d.pool);

  app.get("/opinion/status", async () => {
    const [levels, pending, open, sampleRows, xlen, groups, running] = await Promise.all([
      repo.levelStats(3_600_000),
      d.pool.query<{ n: string }>("SELECT count(*) AS n FROM opinion_text WHERE level = 'NONE' AND reviewed_at IS NULL"),
      d.pool.query<{ n: string }>("SELECT count(*) AS n FROM opinion_incident WHERE status = 'OPEN'"),
      d.pool.query<{ origin: string; n: string }>("SELECT origin, count(*) AS n FROM opinion_sample GROUP BY origin"),
      d.redis.xlen(TEXT_STREAM).catch(() => 0),
      (d.redis.xinfo("GROUPS", TEXT_STREAM) as Promise<unknown[][]>).catch(() => []),
      d.redis.get(INJECT_LOCK),
    ]);
    const group = groups
      .map((g) => {
        const o: Record<string, unknown> = {};
        for (let i = 0; i + 1 < g.length; i += 2) o[String(g[i])] = g[i + 1];
        return o;
      })
      .find((o) => o["name"] === TEXT_GROUP);
    const total = Object.values(levels).reduce((a, b) => a + b, 0);
    return {
      lastHour: { total, levels, twoLevelShare: total ? ((levels["RULE"] ?? 0) + (levels["KNN"] ?? 0)) / total : null },
      pendingReview: Number(pending.rows[0]?.n ?? 0),
      openIncidents: Number(open.rows[0]?.n ?? 0),
      samples: Object.fromEntries(sampleRows.rows.map((r) => [r.origin, Number(r.n)])),
      stream: { length: xlen, pending: Number(group?.["pending"] ?? 0), lag: group?.["lag"] ?? null },
      scenario: running ? JSON.parse(running) : null,
      labels: OPINION_LABEL_NAMES,
      scenarios: OPINION_SCENARIOS,
    };
  });

  app.get("/opinion/texts", async (req, reply) => {
    const q = TextsQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    return repo.recent({ limit: q.data.limit, pending: q.data.pending === "1", ...(q.data.scenario ? { scenario: q.data.scenario } : {}), ...(q.data.activityId ? { activityId: q.data.activityId } : {}) });
  });

  app.post<{ Params: { id: string } }>("/opinion/texts/:id/review", async (req, reply) => {
    const body = ReviewBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const row = await repo.review(req.params.id, body.data.label, body.data.reviewedBy);
    if (!row) return d.fail(reply, 404, "没有这条文本");
    // 审过的进第 2 级样本库，立即生效（design §持续改进：人审过的回流成第 2 级的样本）
    let sample = false;
    if (d.samples) {
      const [v] = await d.samples.embedder.embed([row.text]);
      await d.samples.store.add([{ sampleId: `review:${row.textId}`, label: body.data.label, text: row.text, embedding: v!, origin: "REVIEWED" }], d.samples.embedder.model);
      sample = true;
    }
    return { ...row, sampleAdded: sample };
  });

  app.get("/opinion/incidents", async (req) => {
    const q = z.object({ activityId: z.string().regex(/^\d{1,19}$/).optional() }).safeParse(req.query);
    return repo.listIncidents(30, q.success ? q.data.activityId : undefined);
  });

  app.get("/opinion/series", async (req, reply) => {
    const q = SeriesQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    const { activityId, label } = q.data;
    const to = minuteOf(Date.now());
    const p = d.redis.pipeline();
    const ms: number[] = [];
    for (let m = to - 59 * MINUTE; m <= to; m += MINUTE) {
      ms.push(m);
      p.pfcount(opKeys.affected(activityId, label, m)).pfcount(opKeys.participants(activityId, m));
    }
    const res = (await p.exec()) ?? [];
    const last = await d.redis.get(opKeys.last(activityId, label));
    return {
      activityId,
      label,
      windows: ms.map((minuteMs, i) => ({ minute: new Date(minuteMs).toISOString(), affected: Number(res[2 * i]?.[1] ?? 0), participants: Number(res[2 * i + 1]?.[1] ?? 0) })),
      lastDecision: last ? JSON.parse(last) : null,
    };
  });

  app.get("/opinion/inject", async () => {
    const running = await d.redis.get(INJECT_LOCK);
    return { scenario: running ? JSON.parse(running) : null, scenarios: OPINION_SCENARIOS };
  });

  // 剧本按真实时间发（突发检测按分钟窗口算，要几分钟才能看到告警）；同一时间只跑一个剧本
  app.post("/opinion/inject", async (req, reply) => {
    const body = InjectBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    if (await d.rateLimited(req, reply, "opinion-inject")) return reply;
    const spec = OPINION_SCENARIOS.find((s) => s.id === body.data.scenario)!;
    const runTag = `${spec.id}-${randomBytes(3).toString("hex")}`;
    const texts = buildScenario(spec, body.data.seed ?? Math.floor(Math.random() * 1_000_000), `op_${runTag.replace("-", "_")}_`);
    const startedAt = Date.now();
    const info = { runTag, scenario: spec.id, name: spec.name, activityId: body.data.activityId, texts: texts.length, startedAt: new Date(startedAt).toISOString(), endsAt: new Date(startedAt + spec.minutes * MINUTE).toISOString() };
    const ok = await d.redis.set(INJECT_LOCK, JSON.stringify(info), "PX", spec.minutes * MINUTE + 5_000, "NX");
    if (ok !== "OK") return d.fail(reply, 409, "已经有一个舆情剧本在跑，等它结束再试", { running: JSON.parse((await d.redis.get(INJECT_LOCK)) ?? "null") });
    for (const t of texts) {
      setTimeout(() => {
        pushText(d.redis, {
          textId: `${runTag}-${t.userId}-${t.offsetMs}`,
          source: "SIM",
          activityId: body.data.activityId,
          userId: t.userId,
          text: t.text,
          at: new Date().toISOString(),
          hasDraw: false,
          simLabel: t.label,
          simScenario: runTag,
        }).catch((err: unknown) => req.log.warn({ err: String(err) }, "剧本文本进文本流失败"));
      }, t.offsetMs).unref();
    }
    return reply.code(202).send({ ...info, burstLabel: spec.label, perMinute: spec.perMinute, minutes: spec.minutes });
  });

  // 触发 RCA 的事件流积压（排查台看 RCA 有没有被触发）
  app.get("/opinion/trigger-stream", async () => {
    const [len, groups] = await Promise.all([d.redis.xlen(INCIDENT_STREAM).catch(() => 0), (d.redis.xinfo("GROUPS", INCIDENT_STREAM) as Promise<unknown[][]>).catch(() => [])]);
    return { length: len, groups: groups.length, group: INCIDENT_GROUP };
  });
}
