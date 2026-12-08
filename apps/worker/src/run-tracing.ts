import type { RunEventDraft } from "@marketpilot/contracts";
import type { ModelGateway, ModelUsage, ToolCallRecord } from "@marketpilot/harness";
import { type Attributes, type Context, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import { observationType, tracer } from "./telemetry.js";

// 一个 run 的 span 树：run span → 节点 span → 模型 / 工具 span。
// 节点 span 由业务事件 step.started 切换（图结构改了也不用改这里）；每个 run 一个实例，不用模块级可变状态
// Langfuse 字段（design.md §Trace 结构）：每个 span 带 trace 级字段；模型调用记模型、token、成本和结构化输出，
// 不记 prompt 原文（完整输入靠上下文快照重放，不发到第三方）

// 模型输出进 trace 的上限：结构化字段一般几百字，超了截断
const OUTPUT_MAX_CHARS = 4000;

export interface RunTracingOptions {
  // trace 级字段，挂到这个 run 下的每个 span 上
  traceAttrs?: Attributes;
  // 按 token 算这次调用花了多少美元（和模型账本同一张价目表）
  priceOf?: (u: ModelUsage) => number;
}

export class RunTracing {
  private readonly runCtx: Context;
  private readonly traceAttrs: Attributes;
  private readonly priceOf: ((u: ModelUsage) => number) | undefined;
  private node: { span: Span; ctx: Context } | null = null;

  constructor(runCtx: Context, opts: RunTracingOptions = {}) {
    this.runCtx = runCtx;
    this.traceAttrs = opts.traceAttrs ?? {};
    this.priceOf = opts.priceOf;
  }

  private current(): Context {
    return this.node?.ctx ?? this.runCtx;
  }

  // 包一层事件推送：遇到 step.started 就结束上一个节点 span、开新的
  wrapEmit(emit: (e: RunEventDraft) => Promise<void>): (e: RunEventDraft) => Promise<void> {
    return async (e) => {
      if (e.type === "step.started") {
        this.endNode();
        const span = tracer().startSpan(
          `node.${e.payload.step}`,
          { attributes: { ...this.traceAttrs, ...observationType("chain"), "rca.step": e.payload.step, "rca.title": e.payload.title } },
          this.runCtx,
        );
        this.node = { span, ctx: trace.setSpan(this.runCtx, span) };
      }
      await emit(e);
    };
  }

  endNode(): void {
    this.node?.span.end();
    this.node = null;
  }

  // 工具调用 span（生命周期第 8 步回调，按耗时回填开始时间）
  recordTool(r: ToolCallRecord): void {
    const end = Date.now();
    const span = tracer().startSpan(
      `tool.${r.tool}`,
      {
        startTime: end - r.durationMs,
        attributes: {
          ...this.traceAttrs,
          ...observationType("tool"),
          "tool.name": r.tool,
          "tool.step_id": r.stepId,
          "tool.ok": r.ok,
          "tool.cached": r.cached,
          "tool.evidence_count": r.evidenceIds.length,
          ...(r.evidenceIds.length ? { "tool.evidence_ids": r.evidenceIds } : {}),
          ...(r.errorCode ? { "tool.error_code": r.errorCode } : {}),
        },
      },
      this.current(),
    );
    if (!r.ok) {
      span.setAttribute("langfuse.observation.level", "ERROR");
      span.setStatus({ code: SpanStatusCode.ERROR, message: r.errorCode ?? "error" });
    }
    span.end(end);
  }

  // 模型调用 span
  wrapModel(model: ModelGateway): ModelGateway {
    return {
      call: async (req) => {
        const span = tracer().startSpan(
          `model.${req.purpose}`,
          { attributes: { ...this.traceAttrs, ...observationType("generation"), "gen_ai.operation.name": req.purpose, "gen_ai.tool.name": req.fn.name } },
          this.current(),
        );
        try {
          const res = await model.call(req);
          const usage = { input: res.usage.promptTokens, output: res.usage.completionTokens };
          span.setAttributes({
            "gen_ai.request.model": res.model,
            "gen_ai.usage.input_tokens": usage.input,
            "gen_ai.usage.output_tokens": usage.output,
            "langfuse.observation.usage_details": JSON.stringify(usage),
            "langfuse.observation.output": truncate(JSON.stringify(res.args)),
            "model.fallback": res.fallback,
            ...(this.priceOf ? { "langfuse.observation.cost_details": JSON.stringify({ total: this.priceOf(res.usage) }) } : {}),
          });
          return res;
        } catch (err) {
          span.setAttribute("langfuse.observation.level", "ERROR");
          span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
          throw err;
        } finally {
          span.end();
        }
      },
    };
  }
}

function truncate(s: string | undefined): string {
  if (!s) return "";
  return s.length > OUTPUT_MAX_CHARS ? `${s.slice(0, OUTPUT_MAX_CHARS)}…（已截断）` : s;
}
