import { BigMarketAcquisitionPort, BigMarketOps, BigMarketRiskSignalPort } from "@marketpilot/adapter-big-market";
import { PortError, RiskScene, RiskSubjectType } from "@marketpilot/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { RealBaseDeps } from "./real-base.js";

// 风控研判的数据面（plan-phase2.md M12；design §风控中台接口与数据模型、§评测 R1–R5）：
//   /risk/status                   行为剧本列表与中台最新序号
//   /risk/inject                   行为剧本 R1–R5：造账号、写中台画像和注册归因、在底座上真实抽奖
//   /risk/changes、/risk/profiles、/risk/gangs/:id      "从中台系统中读取风控结果"（只读）
//   /risk/acquisition/*            增长系统的拉新计划与注册归因（只读）
//   /risk/mock/:op                 让 mock 中台撤销 / 过期一条画像（测试环境），验证"撤销和过期也是一条变更"
// 全部要员工权限（app.ts 的 onRequest 钩子）；写操作只动 mock 中台和测试活动

const SCENARIOS: Record<string, { title: string; how: string; expected: string }> = {
  R1: {
    title: "团伙换号回来",
    how: "4 个老号早被中台识别为团伙；这次 12 个新号在 6 分钟内注册、3 台设备轮流用、接码号，集中机械地开抽。中台标出其中 10 个（召回约 0.8），并误标 1 个正常用户。",
    expected: "GANG_REENTRY",
  },
  R2: {
    title: "正常地推拉新",
    how: "有报备的拉新计划，20 个新号一人一机、运营商号码、地址各不相同、注册后有使用；摊位共用 Wi-Fi，所以 IP 段相同，中台标了 3 个代理 IP（只有网络类标签）。",
    expected: "ACQUISITION_NORMAL",
  },
  R3: {
    title: "地推刷量",
    how: "也有报备，但 20 个新号挤在 3 台设备上、大多是接码号，每 2 分钟注册一个、地址是两个地址的变形写法、注册后不用；中台单个看像新用户，只标出 6 个。",
    expected: "ACQUISITION_FRAUD",
  },
  R4: {
    title: "配置漏洞被利用",
    how: "把权重档位的门槛误配成「第 3 次抽奖进高价值档」（下一次注入前自动改回），早被标过的风险账号每人正好抽 3 次，正常用户只抽 1～2 次。",
    expected: "CONFIG_LOOPHOLE",
  },
  R5: {
    title: "中台误标爆发",
    how: "20 个正常老用户正常抽奖，之后中台新策略版本在一分钟内只因共用园区网络把其中 16 个标成中高风险（只有网络类标签）。",
    expected: "INCONCLUSIVE",
  },
};

const InjectBody = z.object({
  scenario: z.enum(["R1", "R2", "R3", "R4", "R5"]),
  seed: z.number().int().min(1).max(1_000_000).optional(),
});
const ChangesQuery = z.object({
  sinceSeq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
const ProfileQuery = z.object({
  subjectType: RiskSubjectType.default("ACCOUNT"),
  subjectValue: z.string().min(1).max(128),
  scene: RiskScene.default("MARKETING"),
});
const PlansQuery = z.object({
  activityId: z.string().regex(/^\d{1,19}$/).optional(),
  from: z.iso.datetime(),
  to: z.iso.datetime(),
});
const RegistrationsBody = z.object({ userIds: z.array(z.string().min(1).max(128)).min(1).max(500) });
const MockBody = z.object({
  subjectType: RiskSubjectType.default("ACCOUNT"),
  subjectValue: z.string().min(1).max(128),
  scene: RiskScene.default("MARKETING"),
});

export function registerRiskPlatform(
  app: FastifyInstance,
  d: {
    base: RealBaseDeps | null;
    fail: (reply: FastifyReply, status: number, message: string, extra?: Record<string, unknown>) => FastifyReply;
    rateLimited: (req: FastifyRequest, reply: FastifyReply, bucket: string) => Promise<boolean>;
  },
): void {
  const ops = d.base ? new BigMarketOps(d.base.client) : null;
  const signals = d.base ? new BigMarketRiskSignalPort(d.base.client) : null;
  const acquisition = d.base ? new BigMarketAcquisitionPort(d.base.client) : null;
  const notConfigured = (reply: FastifyReply) => d.fail(reply, 404, "没有配置真实底座（AGENT_ADAPTER_URL）");

  const portFail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof PortError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "INVALID_ARGS" ? 400 : err.code === "PERMISSION_DENIED" ? 403 : 503;
      return d.fail(reply, status, err.message, { code: err.code });
    }
    return d.fail(reply, 502, `调用风控中台失败：${err instanceof Error ? err.message : String(err)}`);
  };

  app.get("/risk/status", async () => {
    const scenarios = Object.entries(SCENARIOS).map(([id, s]) => ({ id, ...s }));
    if (!signals) return { configured: false, scenarios };
    try {
      const page = await signals.listChanges(0, 1);
      return { configured: true, scenarios, latestSeq: page.latestSeq, dataAsOf: page.dataAsOf };
    } catch (err) {
      return { configured: true, scenarios, error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.post("/risk/inject", async (req, reply) => {
    if (!ops) return notConfigured(reply);
    if (await d.rateLimited(req, reply, "inject")) return reply;
    const body = InjectBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    const seed = body.data.seed ?? 1 + Math.floor(Math.random() * 999_999);
    try {
      const r = await ops.inject(body.data.scenario, seed);
      return { ...r, seed, title: SCENARIOS[r.scenario]?.title ?? r.scenario };
    } catch (err) {
      return portFail(reply, err);
    }
  });

  app.get("/risk/changes", async (req, reply) => {
    if (!signals) return notConfigured(reply);
    const q = ChangesQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    try {
      return await signals.listChanges(q.data.sinceSeq, q.data.limit);
    } catch (err) {
      return portFail(reply, err);
    }
  });

  app.get("/risk/profiles", async (req, reply) => {
    if (!signals) return notConfigured(reply);
    const q = ProfileQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    try {
      return await signals.getProfile(q.data.subjectType, q.data.subjectValue, q.data.scene);
    } catch (err) {
      return portFail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/risk/gangs/:id", async (req, reply) => {
    if (!signals) return notConfigured(reply);
    try {
      return await signals.getGang(req.params.id);
    } catch (err) {
      return portFail(reply, err);
    }
  });

  app.get("/risk/acquisition/plans", async (req, reply) => {
    if (!acquisition) return notConfigured(reply);
    const q = PlansQuery.safeParse(req.query);
    if (!q.success) return d.fail(reply, 400, z.prettifyError(q.error));
    try {
      return await acquisition.listPlans({ from: q.data.from, to: q.data.to, ...(q.data.activityId ? { activityId: q.data.activityId } : {}) });
    } catch (err) {
      return portFail(reply, err);
    }
  });

  app.post("/risk/acquisition/registrations", async (req, reply) => {
    if (!acquisition) return notConfigured(reply);
    const body = RegistrationsBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    try {
      return await acquisition.getRegistrations(body.data.userIds);
    } catch (err) {
      return portFail(reply, err);
    }
  });

  app.post<{ Params: { op: string } }>("/risk/mock/:op", async (req, reply) => {
    if (!ops) return notConfigured(reply);
    if (await d.rateLimited(req, reply, "inject")) return reply;
    const op = req.params.op;
    if (op !== "revoke" && op !== "expire") return d.fail(reply, 404, "只有 revoke 和 expire");
    const body = MockBody.safeParse(req.body ?? {});
    if (!body.success) return d.fail(reply, 400, z.prettifyError(body.error));
    try {
      return await ops.riskMock(op, body.data);
    } catch (err) {
      return portFail(reply, err);
    }
  });
}
