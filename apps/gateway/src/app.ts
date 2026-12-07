import {
  SubmitRunRequest,
  TERMINAL_RUN_STATUSES,
} from "@marketpilot/contracts";
import {
  generateDataset,
  PgFakeStore,
  SCENARIO_IDS,
  SCENARIO_TITLES,
} from "@marketpilot/simulator";
import {
  contextFromTraceparent,
  injectTraceparent,
  type KnowledgeRuntime,
  type ModelLedger,
  PgEvidenceStore,
  RunQueue,
  RunRepo,
  withSpan,
} from "@marketpilot/worker";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { z } from "zod";
import {
  InviteAuth,
  parseCookies,
  SESSION_COOKIE,
  sessionCookie,
} from "./auth.js";
import type { DeepHealth } from "./deep-health.js";
import type { EventHub } from "./event-hub.js";
import { registerFeedback } from "./feedback.js";
import { registerCopilot } from "./copilot.js";
import { type RealBaseDeps, registerRealBase } from "./real-base.js";
import { registerRiskPlatform } from "./risk-platform.js";
import { registerRiskJudge } from "./risk-judge.js";
import { registerKnowledge } from "./knowledge.js";
import { pushText, registerOpinion } from "./opinion.js";
import type { Embedder } from "@marketpilot/knowledge";
import type { SampleStore } from "@marketpilot/opinion";

// gateway（design.md §接入层、§SSE 事件类型；plan.md M7 / M8）
// 提交和订阅分开：POST /runs 立即返回 runId；GET /runs/:id/events 订阅 SSE，支持 Last-Event-ID 续传

export interface GatewayConfig {
  // 普通邀请码：配了员工码时只能进底座抽奖页；没配员工码时按员工处理
  inviteCodes: string[];
  // 员工码（客服 / 运营）：能进 Agent 排查台、运营后台、监控
  staffCodes?: string[];
  sessionSecret: string;
  secureCookie: boolean;
  // 登录 cookie 的 Domain（例如主站域名本身）；不配就只对主站生效
  cookieDomain?: string;
  // 叠加真实底座时，底座自己的子站点地址（抽奖页 / 运营后台 / 监控），演示页顶栏放链接
  showcase?: { raffle?: string; erp?: string; grafana?: string };
  // 每个 IP 每分钟最多提交 / 注入几次
  rateLimitPerMin: number;
  heartbeatMs: number;
  // SSE 兜底轮询间隔（NOTIFY 丢了也能推）
  ssePollMs: number;
}

export interface GatewayDeps {
  pool: pg.Pool;
  redis: Redis;
  hub: EventHub;
  ledger: ModelLedger;
  config: GatewayConfig;
  modelName: string;
  // readiness：优雅退出时置为 false
  isReady?: () => boolean;
  // 真实底座（Java agent-adapter）；没配置时只能用仿真底座
  realBase?: RealBaseDeps | null;
  // 活动配置 Copilot 开关（还要求接了真实底座）
  copilotEnabled?: boolean;
  // 深度健康检查（底座、模型密钥、worker），给站外巡检用
  deepProbe?: () => Promise<DeepHealth>;
  // 知识库（plan-phase2.md M14）；没配时知识库接口返回 503
  knowledge?: KnowledgeRuntime | null;
  // 舆情快路径（plan-phase2.md M15）：人工复核进样本库要算向量；没配时复核只改标签
  opinionSamples?: { store: SampleStore; embedder: Embedder } | null;
  // 抽奖页反馈进舆情文本流；默认开
  opinionStream?: boolean;
}

const TERMINAL_EVENTS = new Set([
  "run.completed",
  "copilot.completed",
  "faq.completed",
  "risk.completed",
  "run.failed",
  "run.cancelled",
]);

const InjectBody = z.object({
  scenario: z.enum(SCENARIO_IDS),
  distractor: z.boolean().default(false),
  seed: z.number().int().min(1).max(1_000_000).optional(),
});

export function buildApp(d: GatewayDeps): FastifyInstance {
  const app = Fastify({
    logger: { level: process.env["LOG_LEVEL"] ?? "info" },
    trustProxy: true,
    bodyLimit: 64 * 1024,
  });
  const runs = new RunRepo(d.pool);
  const queue = new RunQueue(d.redis);
  const fakeStore = new PgFakeStore(d.pool);
  const evidence = new PgEvidenceStore(d.pool);
  const auth = new InviteAuth(
    d.config.inviteCodes,
    d.config.sessionSecret,
    d.config.staffCodes ?? [],
  );

  const cookieOpts = () => ({
    secure: d.config.secureCookie,
    ...(d.config.cookieDomain ? { domain: d.config.cookieDomain } : {}),
  });
  const fail = (
    reply: FastifyReply,
    status: number,
    message: string,
    extra: Record<string, unknown> = {},
  ) => reply.code(status).send({ error: true, message, ...extra });

  // ---------- 鉴权：健康检查和登录之外都要邀请码；普通用户只能用抽奖页的接口（/raffle/*），排查台的接口要员工权限 ----------
  const roleOf = (req: FastifyRequest) =>
    auth.role(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0] ?? "";
    if (path.startsWith("/healthz") || path.startsWith("/auth/")) return;
    const role = roleOf(req);
    if (!role) return fail(reply, 401, "请先输入邀请码");
    if (role !== "staff" && !path.startsWith("/raffle/"))
      return fail(reply, 403, "这里是客服 / 运营的排查台，需要员工权限", {
        code: "STAFF_ONLY",
      });
  });

  // 按 IP 限流（Redis 固定窗口，每分钟）
  async function rateLimited(
    req: FastifyRequest,
    reply: FastifyReply,
    bucket: string,
  ): Promise<boolean> {
    const key = `rl:${bucket}:${req.ip}:${Math.floor(Date.now() / 60_000)}`;
    const n = await d.redis.incr(key);
    if (n === 1) await d.redis.expire(key, 70);
    if (n > d.config.rateLimitPerMin) {
      void fail(
        reply,
        429,
        `操作太频繁了，每分钟最多 ${d.config.rateLimitPerMin} 次，请稍后再试`,
      );
      return true;
    }
    return false;
  }

  // ---------- 健康检查 ----------
  app.get("/healthz/live", async () => ({ ok: true }));
  app.get("/healthz/ready", async (_req, reply) => {
    try {
      if (d.isReady && !d.isReady()) return fail(reply, 503, "draining");
      await d.pool.query("SELECT 1");
      await d.redis.ping();
      return { ok: true, eventHub: d.hub.connected };
    } catch (err) {
      return fail(reply, 503, `not ready: ${String(err)}`);
    }
  });
  // 没配深度检查时（单测、本地开发）退化成 ready
  app.get("/healthz/deep", async (_req, reply) => {
    if (!d.deepProbe) return reply.redirect("/healthz/ready");
    const r = await d.deepProbe();
    if (!r.ok) reply.code(503);
    return r;
  });

  // ---------- 登录 ----------
  app.get("/auth/me", async (req) => ({
    required: auth.enabled,
    authenticated: roleOf(req) !== null,
    role: roleOf(req),
    model: d.modelName,
    showcase: d.config.showcase ?? {},
  }));
  app.post("/auth/login", async (req, reply) => {
    if (await rateLimited(req, reply, "login")) return reply;
    const code = z.object({ code: z.string().max(128) }).safeParse(req.body);
    const hit = code.success ? auth.login(code.data.code) : null;
    if (!auth.enabled) return { ok: true, role: "staff" };
    if (!hit) return fail(reply, 401, "邀请码不对");
    reply.header("set-cookie", sessionCookie(hit.token, cookieOpts()));
    return { ok: true, role: hit.role };
  });
  app.post("/auth/logout", async (_req, reply) => {
    reply.header(
      "set-cookie",
      sessionCookie("", { ...cookieOpts(), maxAgeSec: 0 }),
    );
    return { ok: true };
  });
  // 给 Caddy forward_auth 用：抽奖页登录即可；运营后台、监控要员工权限（?role=staff）。
  // 权限不够也回 401，让 Caddy 跳回主站，主站按角色给出提示
  app.get<{ Querystring: { role?: string } }>(
    "/auth/check",
    async (req, reply) => {
      const role = roleOf(req);
      if (!role) return fail(reply, 401, "请先输入邀请码");
      if (req.query.role === "staff" && role !== "staff")
        return fail(reply, 401, "需要员工权限");
      return reply.code(204).send();
    },
  );

  // ---------- 仿真底座（只写 fake_base，不碰任何真实系统） ----------
  app.get("/demo/scenarios", async () =>
    SCENARIO_IDS.map((id) => ({ id, title: SCENARIO_TITLES[id] })),
  );

  app.post("/demo/inject", async (req, reply) => {
    if (await rateLimited(req, reply, "inject")) return reply;
    const body = InjectBody.safeParse(req.body ?? {});
    if (!body.success) return fail(reply, 400, z.prettifyError(body.error));
    const seed = body.data.seed ?? 1 + Math.floor(Math.random() * 99_999);
    const ds = generateDataset({
      scenario: body.data.scenario,
      seed,
      users: 200,
      distractor: body.data.distractor,
    });
    await fakeStore.save(ds);
    return {
      datasetId: ds.datasetId,
      scenario: ds.scenario,
      title: SCENARIO_TITLES[ds.scenario],
      distractor: ds.distractor,
      seed,
      targetUserId: ds.targetUserId,
      activityId: ds.activity.activityId,
      ticketText: ds.ticketText,
      dataAsOf: ds.dataAsOf,
      expected: ds.expected,
    };
  });

  registerRealBase(app, {
    pool: d.pool,
    runs,
    base: d.realBase ?? null,
    fail,
    rateLimited,
  });
  registerRiskPlatform(app, { base: d.realBase ?? null, fail, rateLimited });
  registerRiskJudge(app, { pool: d.pool, redis: d.redis, runs, queue, ledger: d.ledger, base: d.realBase ?? null, fail, rateLimited });
  registerCopilot(app, {
    pool: d.pool,
    runs,
    queue,
    ledger: d.ledger,
    base: d.copilotEnabled && d.realBase ? d.realBase : null,
    fail,
    rateLimited,
  });
  registerFeedback(app, {
    pool: d.pool,
    runs,
    queue,
    ledger: d.ledger,
    fail,
    rateLimited,
    textStream: d.opinionStream === false ? null : (t) => pushText(d.redis, t),
  });
  registerOpinion(app, { pool: d.pool, redis: d.redis, samples: d.opinionSamples ?? null, fail, rateLimited });
  registerKnowledge(app, { pool: d.pool, runs, knowledge: d.knowledge ?? null, fail, rateLimited });

  // ---------- run ----------
  app.post("/runs", async (req, reply) => {
    const body = SubmitRunRequest.safeParse(req.body);
    if (!body.success) return fail(reply, 400, z.prettifyError(body.error));
    if (await d.ledger.exhausted())
      return fail(reply, 429, d.ledger.guard() ?? "今日演示额度已用完");
    if (await rateLimited(req, reply, "runs")) return reply;
    const traceparentIn =
      typeof req.headers["traceparent"] === "string"
        ? req.headers["traceparent"]
        : undefined;
    return withSpan(
      "POST /runs",
      { "http.method": "POST", "http.route": "/runs" },
      async (span) => {
        const traceparent = injectTraceparent();
        const { run, deduplicated } = await runs.create(body.data, {
          createdBy: req.ip,
          ...(traceparent ? { traceparent } : {}),
        });
        span.setAttribute("run.id", run.runId);
        if (!deduplicated) {
          await queue.enqueue(run.runId, traceparent);
          await runs.markEnqueued(run.runId);
        }
        return reply
          .code(202)
          .send({
            runId: run.runId,
            status: run.status,
            deduplicated,
            traceId: run.traceId,
          });
      },
      contextFromTraceparent(traceparentIn),
    );
  });

  // 来源：底座抽奖页的用户反馈 / 排查台里的演练（提交人 IP 不往外给）
  app.get("/runs", async () =>
    (await runs.listRecent(20)).map(({ input, report, createdBy, ...r }) => ({
      ...r,
      source: createdBy?.startsWith("raffle:") ? "feedback" : "console",
      ticket: input.ticketText.slice(0, 80),
      verdict: report?.verdict ?? null,
    })),
  );

  app.get<{ Params: { id: string } }>("/runs/:id", async (req, reply) => {
    const run = await runs.get(req.params.id);
    return run ?? fail(reply, 404, "run 不存在");
  });

  app.get<{ Params: { id: string } }>("/runs/:id/evidence", async (req) =>
    evidence.list(req.params.id),
  );

  app.post<{ Params: { id: string } }>(
    "/runs/:id/cancel",
    async (req, reply) => {
      const ok = await runs.cancel(req.params.id);
      return ok ? { ok: true } : fail(reply, 409, "run 已经结束或不存在");
    },
  );

  // SSE：先补发 Last-Event-ID 之后的历史事件，再等 NOTIFY 推新事件；每 15 秒一次心跳；终态事件发完就关闭
  app.get<{ Params: { id: string }; Querystring: { lastEventId?: string } }>(
    "/runs/:id/events",
    async (req, reply) => {
      const runId = req.params.id;
      const run = await runs.get(runId);
      if (!run) return fail(reply, 404, "run 不存在");
      const header = req.headers["last-event-id"];
      let last =
        Number(
          (typeof header === "string" ? header : undefined) ??
            req.query.lastEventId ??
            0,
        ) || 0;

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        // 让 Nginx / Caddy 之类的反向代理不要缓冲
        "x-accel-buffering": "no",
      });
      res.write("retry: 2000\n\n");

      let closed = false;
      let pumping = false;
      let again = false;
      const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        clearInterval(heartbeat);
        clearInterval(poll);
        res.end();
      };
      const pump = async (): Promise<void> => {
        if (closed) return;
        if (pumping) {
          again = true;
          return;
        }
        pumping = true;
        try {
          do {
            again = false;
            const events = await runs.eventsAfter(runId, last);
            for (const e of events) {
              res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
              last = e.seq;
              if (TERMINAL_EVENTS.has(e.type)) return close();
            }
            // run 已经是终态但终态事件早就发过了（例如续传位置在终态之后）
            if (events.length === 0) {
              const r = await runs.get(runId);
              if (r && TERMINAL_RUN_STATUSES.includes(r.status)) return close();
            }
          } while (again && !closed);
        } catch (err) {
          req.log.warn({ err }, "SSE 补拉事件失败");
        } finally {
          pumping = false;
        }
      };
      const unsubscribe = d.hub.subscribe(runId, () => void pump());
      const heartbeat = setInterval(
        () => res.write(`: ping\n\n`),
        d.config.heartbeatMs,
      );
      const poll = setInterval(() => void pump(), d.config.ssePollMs);
      req.raw.on("close", close);
      await pump();
    },
  );

  // ---------- 评测 ----------
  app.get("/eval/latest", async (_req, reply) => {
    const r = await d.pool.query(
      "SELECT id, created_at, mode, passed, summary FROM eval_report ORDER BY id DESC LIMIT 1",
    );
    return r.rows[0] ?? fail(reply, 404, "还没有评测结果");
  });

  return app;
}
