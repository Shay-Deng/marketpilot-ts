import type { ModelGateway } from "@marketpilot/harness";
import { context } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { RunTracing } from "../src/run-tracing.js";
import { initTelemetry, langfuseTraceAttrs, observationType, withSpan } from "../src/telemetry.js";

// design.md §Trace 结构：run → 节点 → 模型 / 工具 span；Langfuse 按观测类型和 trace 级字段展示
const exporter = new InMemorySpanExporter();
const telemetry = initTelemetry("test", { exporter });
afterAll(() => telemetry.shutdown());

const model: ModelGateway = {
  call: async <T>() => ({ args: { hypothesis: "库存回写延迟", nextEvidence: "S5" } as T, model: "qwen-plus", usage: { promptTokens: 1000, completionTokens: 200 }, fallback: false }),
};

describe("RunTracing 的 Langfuse 字段", () => {
  it("每个 span 都带 trace 级字段；模型调用是 generation，记 token、成本和结构化输出，不记 prompt", async () => {
    await withSpan("rca.run", { ...langfuseTraceAttrs("rca", "run-1"), ...observationType("agent") }, async () => {
      const t = new RunTracing(context.active(), { traceAttrs: langfuseTraceAttrs("rca", "run-1"), priceOf: (u) => u.promptTokens * 0.000001 });
      const emit = t.wrapEmit(async () => undefined);
      await emit({ runId: "run-1", type: "step.started", payload: { step: "hypothesize", title: "提出假设" } } as never);
      await t.wrapModel(model).call({ purpose: "decide", messages: [{ role: "user", content: "工单原文：手机号 138xxxx" }], fn: { name: "decide_next_step", description: "", schema: z.any() } });
      t.recordTool({ tool: "getRaffleTrace", stepId: "s1", ok: false, cached: false, durationMs: 12, evidenceIds: [], errorCode: "TIMEOUT" } as never);
      t.endNode();
    });

    const spans = exporter.getFinishedSpans();
    const byName = (n: string) => spans.find((s) => s.name === n)!;
    for (const s of spans) {
      expect(s.attributes["langfuse.trace.name"]).toBe("rca.run");
      expect(s.attributes["langfuse.trace.tags"]).toEqual(["rca"]);
    }
    expect(byName("rca.run").attributes["langfuse.observation.type"]).toBe("agent");
    expect(byName("node.hypothesize").attributes["langfuse.observation.type"]).toBe("chain");

    const gen = byName("model.decide").attributes;
    expect(gen["langfuse.observation.type"]).toBe("generation");
    expect(gen["gen_ai.request.model"]).toBe("qwen-plus");
    expect(JSON.parse(String(gen["langfuse.observation.usage_details"]))).toEqual({ input: 1000, output: 200 });
    expect(JSON.parse(String(gen["langfuse.observation.cost_details"])).total).toBeCloseTo(0.001);
    expect(String(gen["langfuse.observation.output"])).toContain("库存回写延迟");
    // prompt 原文不进 trace
    expect(JSON.stringify(gen)).not.toContain("工单原文");

    const tool = byName("tool.getRaffleTrace").attributes;
    expect(tool["langfuse.observation.type"]).toBe("tool");
    expect(tool["langfuse.observation.level"]).toBe("ERROR");
  });
});
