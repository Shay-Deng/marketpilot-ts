import { PortError, type PortErrorCode } from "@marketpilot/contracts";

// Java agent-adapter 的 HTTP 客户端（design.md §底座适配层）。
// 令牌放请求头 X-Agent-Token；错误统一是 {code, message}，code 与 PortErrorCode 一致
export interface AgentAdapterConfig {
  baseUrl: string;
  token: string;
  // 单次请求超时，默认 10 秒；命令执行会在 Java 侧等待回读，单独放宽
  timeoutMs?: number;
}

const CODES = new Set<PortErrorCode>(["NOT_FOUND", "TRANSIENT", "INVALID_ARGS", "PERMISSION_DENIED"]);

export class AgentAdapterClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(cfg: AgentAdapterConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.token = cfg.token;
    this.timeoutMs = cfg.timeoutMs ?? 10_000;
  }

  static fromEnv(env: NodeJS.ProcessEnv): AgentAdapterClient | null {
    const baseUrl = env["AGENT_ADAPTER_URL"];
    if (!baseUrl) return null;
    return new AgentAdapterClient({ baseUrl, token: env["AGENT_ADAPTER_TOKEN"] ?? "" });
  }

  async request(method: "GET" | "POST", path: string, body?: unknown, timeoutMs?: number): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers: { "x-agent-token": this.token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      // 网络不通、超时都当瞬时错误，交给 harness 的重试与熔断
      throw new PortError("TRANSIENT", `agent-adapter 不可达：${String(err)}`);
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // 非 JSON 响应按下面的状态码处理
    }
    if (res.ok) return json;
    const e = (json ?? {}) as { code?: unknown; message?: unknown };
    const code = typeof e.code === "string" && CODES.has(e.code as PortErrorCode) ? (e.code as PortErrorCode) : res.status === 401 ? "PERMISSION_DENIED" : "TRANSIENT";
    const message = typeof e.message === "string" ? e.message : `agent-adapter 返回 ${res.status}`;
    throw new PortError(code, message);
  }
}
