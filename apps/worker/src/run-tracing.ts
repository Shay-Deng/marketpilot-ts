import type { RunEventDraft } from "@marketpilot/contracts";
import type { ModelGateway, ToolCallRecord } from "@marketpilot/harness";
import { type Context, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import { tracer } from "./telemetry.js";

// 一个 run 的 span 树：run span → 节点 span → 模型 / 工具 span。
// 节点 span 由业务事件 step.started 切换（图结构改了也不用改这里）；每个 run 一个实例，不用模块级可变状态

export class RunTracing {
  private readonly runCtx: Context;
  private node: { span: Span; ctx: Context } | null = null;

  constructor(runCtx: Context) {
    this.runCtx = runCtx;
  }

  private current(): Context {
    return this.node?.ctx ?? this.runCtx;
  }

  // 包一层事件推送：遇到 step.started 就结束上一个节点 span、开新的
  wrapEmit(emit: (e: RunEventDraft) => Promise<void>): (e: RunEventDraft) => Promise<void> {
    return async (e) => {
      if (e.type === "step.started") {
        this.endNode();
        const span = tracer().startSpan(`node.${e.payload.step}`, { attributes: { "rca.step": e.payload.step, "rca.title": e.payload.title } }, this.runCtx);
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
        attributes: { "tool.name": r.tool, "tool.step_id": r.stepId, "tool.ok": r.ok, "tool.cached": r.cached, "tool.evidence_count": r.evidenceIds.length, ...(r.errorCode ? { "tool.error_code": r.errorCode } : {}) },
      },
      this.current(),
    );
    if (!r.ok) span.setStatus({ code: SpanStatusCode.ERROR, message: r.errorCode ?? "error" });
    span.end(end);
  }

  // 模型调用 span
  wrapModel(model: ModelGateway): ModelGateway {
    return {
      call: async (req) => {
        const span = tracer().startSpan(`model.${req.purpose}`, { attributes: { "gen_ai.operation.name": req.purpose } }, this.current());
        try {
          const res = await model.call(req);
          span.setAttributes({ "gen_ai.request.model": res.model, "gen_ai.usage.input_tokens": res.usage.promptTokens, "gen_ai.usage.output_tokens": res.usage.completionTokens, "model.fallback": res.fallback });
          return res;
        } catch (err) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
          throw err;
        } finally {
          span.end();
        }
      },
    };
  }
}
