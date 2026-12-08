import { type Attributes, type Context, context, propagation, ROOT_CONTEXT, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, ConsoleSpanExporter, SimpleSpanProcessor, type SpanExporter, TracerProvider } from "@opentelemetry/sdk-trace";

// Trace（design.md §Trace 结构；plan.md §3 #17）：run 是一条 trace，下面是节点 span，再下面是模型调用和工具调用 span。
// traceparent 贯穿 gateway → 队列消息 → worker → 工具调用。
// 导出：配了 OTEL_EXPORTER_OTLP_ENDPOINT 就走 OTLP；配了 LANGFUSE_* 就导到 Langfuse 的 OTLP 入口；都没配不导出。

export interface TelemetryHandle {
  provider: TracerProvider;
  shutdown: () => Promise<void>;
}

function defaultExporter(env: Record<string, string | undefined>): SpanExporter | null {
  if (env["OTEL_EXPORTER_OTLP_ENDPOINT"]) return new OTLPTraceExporter();
  const pk = env["LANGFUSE_PUBLIC_KEY"];
  const sk = env["LANGFUSE_SECRET_KEY"];
  if (pk && sk) {
    const base = (env["LANGFUSE_BASE_URL"] ?? "https://cloud.langfuse.com").replace(/\/+$/, "");
    return new OTLPTraceExporter({
      url: `${base}/api/public/otel/v1/traces`,
      // x-langfuse-ingestion-version=4：Langfuse 文档要求直连 OTLP 带上，否则入库可能延迟到 10 分钟
      headers: { Authorization: `Basic ${Buffer.from(`${pk}:${sk}`).toString("base64")}`, "x-langfuse-ingestion-version": "4" },
    });
  }
  if (env["OTEL_CONSOLE"] === "1") return new ConsoleSpanExporter();
  return null;
}

// 进程启动时调用一次；测试传入 InMemorySpanExporter
export function initTelemetry(serviceName: string, opts: { exporter?: SpanExporter; env?: Record<string, string | undefined> } = {}): TelemetryHandle {
  const env = opts.env ?? process.env;
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  const exporter = opts.exporter ?? defaultExporter(env);
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": serviceName }),
    spanProcessors: exporter ? [opts.exporter ? new SimpleSpanProcessor({ exporter }) : new BatchSpanProcessor({ exporter })] : [],
  });
  trace.setGlobalTracerProvider(provider);
  return { provider, shutdown: () => provider.shutdown() };
}

// Langfuse 的 trace 级字段（名字、标签、runId）：文档要求每个 span 都带，按它过滤才可靠。
// 只放这几个标识，不放工单原文；userId 等业务字段不进 trace 级
export function langfuseTraceAttrs(agent: string, runId?: string): Record<string, string | string[]> {
  return {
    "langfuse.trace.name": `${agent}.run`,
    "langfuse.trace.tags": [agent],
    ...(runId ? { "langfuse.trace.metadata.run_id": runId } : {}),
  };
}

// 按 span 类型挂 Langfuse 的观测类型：run → agent，节点 → chain，模型调用 → generation，工具调用 → tool
export type ObservationType = "agent" | "chain" | "generation" | "tool" | "span";
export function observationType(t: ObservationType): Record<string, string> {
  return { "langfuse.observation.type": t };
}

export function tracer() {
  return trace.getTracer("marketpilot");
}

export function injectTraceparent(ctx: Context = context.active()): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  return carrier["traceparent"];
}

export function contextFromTraceparent(traceparent: string | undefined | null): Context {
  return traceparent ? propagation.extract(ROOT_CONTEXT, { traceparent }) : ROOT_CONTEXT;
}

export function traceIdFromTraceparent(traceparent: string | undefined | null): string | undefined {
  return traceparent?.split("-")[1];
}

// 在一个 span 里执行；异常记到 span 上再抛出
export async function withSpan<T>(name: string, attrs: Attributes, fn: (span: Span) => Promise<T>, parent?: Context): Promise<T> {
  const ctx = parent ?? context.active();
  return tracer().startActiveSpan(name, { attributes: attrs }, ctx, async (span) => {
    try {
      const r = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return r;
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      span.end();
    }
  });
}
