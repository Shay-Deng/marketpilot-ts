import { z } from "zod";

// 模型网关（CLAUDE.md 技术栈：OpenAI 兼容接口，主备模型都走环境变量；测试和 CI 默认 Mock）
// 每次模型调用都是"渲染好的上下文 + 强制调用一个函数"：模型只能通过函数参数回答，
// 参数用 zod 校验，校验失败算一次失败调用，不把自由文本当结论。

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ModelFunction<T = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<T>;
}

export interface ModelRequest<T = unknown> {
  // 这次调用的用途，用于 trace 和 Mock 剧本
  purpose: string;
  messages: ChatMessage[];
  fn: ModelFunction<T>;
  // 结构化的状态视图：真实模型忽略它（它看到的是 messages 里的渲染文本），Mock 按它出剧本
  state?: unknown;
  signal?: AbortSignal;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ModelResponse<T = unknown> {
  args: T;
  model: string;
  usage: ModelUsage;
  // 是否用了备用模型
  fallback: boolean;
}

export class ModelError extends Error {
  readonly kind: "TRANSPORT" | "BAD_OUTPUT" | "BUDGET";
  constructor(kind: "TRANSPORT" | "BAD_OUTPUT" | "BUDGET", message: string) {
    super(message);
    this.kind = kind;
    this.name = "ModelError";
  }
}

export interface ModelGateway {
  call<T>(req: ModelRequest<T>): Promise<ModelResponse<T>>;
}

export interface ModelEndpoint {
  baseUrl: string;
  model: string;
  apiKey: string;
}

// 从环境变量读主备模型配置；主模型没配时返回 null（调用方改用 Mock）
export function endpointsFromEnv(env: Record<string, string | undefined>): { primary: ModelEndpoint; fallback: ModelEndpoint | null } | null {
  const pick = (prefix: string): ModelEndpoint | null => {
    const baseUrl = env[`${prefix}MODEL_BASE_URL`];
    const model = env[`${prefix}MODEL_NAME`];
    const apiKey = env[`${prefix}MODEL_API_KEY`];
    return baseUrl && model && apiKey ? { baseUrl: baseUrl.replace(/\/+$/, ""), model, apiKey } : null;
  };
  const primary = pick("");
  if (!primary) return null;
  return { primary, fallback: pick("FALLBACK_") };
}

// 从模型的文本回复里抠出 JSON（有的兼容接口不支持指定函数，只能退回文本）
export function parseJsonLoose(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new ModelError("BAD_OUTPUT", "模型回复里没有 JSON");
  return JSON.parse(body.slice(start, end + 1));
}

interface ChatCompletion {
  model?: string;
  choices?: { message?: { content?: string | null; tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface OpenAiGatewayOptions {
  primary: ModelEndpoint;
  fallback?: ModelEndpoint | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  // 每次调用后回调用量，用于记账和每日预算
  onUsage?: (u: ModelUsage & { model: string; purpose: string }) => void;
  // 调用前检查预算；返回字符串表示拒绝原因
  budgetGuard?: () => string | null;
}

export class OpenAiCompatibleGateway implements ModelGateway {
  private readonly o: OpenAiGatewayOptions;
  constructor(o: OpenAiGatewayOptions) {
    this.o = o;
  }

  async call<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
    const denied = this.o.budgetGuard?.();
    if (denied) throw new ModelError("BUDGET", denied);
    try {
      return await this.callOne(this.o.primary, req, false);
    } catch (err) {
      // 只有传输类错误（超时、5xx、限流）才切备用模型；输出格式错误换模型也大概率一样
      if (!this.o.fallback || !(err instanceof ModelError) || err.kind !== "TRANSPORT" || req.signal?.aborted) throw err;
      return this.callOne(this.o.fallback, req, true);
    }
  }

  private async callOne<T>(ep: ModelEndpoint, req: ModelRequest<T>, fallback: boolean): Promise<ModelResponse<T>> {
    const fetchImpl = this.o.fetchImpl ?? fetch;
    const parameters = z.toJSONSchema(req.fn.schema, { target: "draft-7" });
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 60_000);
    const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetchImpl(`${ep.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ep.apiKey}` },
        body: JSON.stringify({
          model: ep.model,
          temperature: 0,
          messages: req.messages,
          tools: [{ type: "function", function: { name: req.fn.name, description: req.fn.description, parameters } }],
          tool_choice: { type: "function", function: { name: req.fn.name } },
        }),
        signal,
      });
    } catch (err) {
      throw new ModelError("TRANSPORT", `模型请求失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const kind = res.status === 429 || res.status >= 500 ? "TRANSPORT" : "BAD_OUTPUT";
      throw new ModelError(kind, `模型接口返回 ${res.status}：${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as ChatCompletion;
    const msg = data.choices?.[0]?.message;
    const rawArgs = msg?.tool_calls?.[0]?.function?.arguments;
    let parsed: unknown;
    try {
      parsed = rawArgs ? JSON.parse(rawArgs) : parseJsonLoose(msg?.content ?? "");
    } catch (err) {
      throw new ModelError("BAD_OUTPUT", `模型返回的参数不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
    }
    const checked = req.fn.schema.safeParse(parsed);
    if (!checked.success) throw new ModelError("BAD_OUTPUT", `模型返回的参数不符合 ${req.fn.name} 的 schema：${z.prettifyError(checked.error)}`);
    const usage = { promptTokens: data.usage?.prompt_tokens ?? 0, completionTokens: data.usage?.completion_tokens ?? 0 };
    this.o.onUsage?.({ ...usage, model: ep.model, purpose: req.purpose });
    return { args: checked.data, model: data.model ?? ep.model, usage, fallback };
  }
}
