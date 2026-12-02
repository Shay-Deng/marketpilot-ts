// 底座发奖依赖的外部服务「OpenAI 账户服务」的仿真桩（底座 gateway.config.apiHost，默认 127.0.0.1:8091）
// 底座 openai_use_count 类奖品发放时调 POST /api/v1/account/adjust_quota，要求返回 code=0000，否则发奖失败。
// 故障注入器通过 /__admin/state 切换可用 / 不可用，用来制造真实的"下游故障导致发奖卡住"。
import http from "node:http";

const port = Number(process.env.PORT ?? 8091);
// 管理接口令牌：为空时不校验（只在本机 / 测试网络里暴露）
const adminToken = process.env.STUB_ADMIN_TOKEN ?? "";
let up = true;
let since = new Date().toISOString();
// 每个用户累计调增的额度，便于核对补发是否真的到账
const quotas = new Map();

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch {
        resolve(null);
      }
    });
  });
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://stub");
    if (url.pathname === "/healthz") return send(res, 200, { up, since });

    if (url.pathname.startsWith("/__admin/")) {
      if (adminToken && req.headers["x-admin-token"] !== adminToken) return send(res, 401, { code: "UNAUTHORIZED" });
      if (url.pathname === "/__admin/state" && req.method === "POST") {
        const body = await readBody(req);
        if (!body || typeof body.up !== "boolean") return send(res, 400, { code: "INVALID_ARGS", info: "需要 {up:boolean}" });
        up = body.up;
        since = new Date().toISOString();
        console.log(`[stub] state -> ${up ? "UP" : "DOWN"}`);
        return send(res, 200, { up, since });
      }
      if (url.pathname === "/__admin/quota" && req.method === "GET") {
        const userId = url.searchParams.get("userId") ?? "";
        return send(res, 200, { userId, totalQuota: quotas.get(userId) ?? 0 });
      }
      return send(res, 404, { code: "NOT_FOUND" });
    }

    if (url.pathname === "/api/v1/account/adjust_quota" && req.method === "POST") {
      const body = await readBody(req);
      if (!up) {
        console.log(`[stub] DOWN, reject adjust_quota openid=${body?.openid}`);
        return send(res, 503, { code: "0001", info: "服务不可用" });
      }
      if (!body || !body.openid || !Number.isInteger(body.increaseQuota)) {
        return send(res, 200, { code: "0002", info: "参数错误" });
      }
      const total = (quotas.get(body.openid) ?? 0) + body.increaseQuota;
      quotas.set(body.openid, total);
      console.log(`[stub] adjust_quota openid=${body.openid} +${body.increaseQuota} total=${total}`);
      return send(res, 200, { code: "0000", info: "调用成功", data: { totalQuota: total, surplusQuota: total } });
    }
    send(res, 404, { code: "NOT_FOUND" });
  })
  .listen(port, () => console.log(`[stub] openai-account-stub listening on ${port}`));
