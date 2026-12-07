import type { RiskGraph } from "./graph.js";
import type { RiskInput, RiskStateT } from "./state.js";

// 运行一次研判：thread_id 就是 runId，已有 checkpoint 时从断点继续（和 RCA 一样）
export async function runRisk(graph: RiskGraph, o: { runId: string; input: RiskInput; signal?: AbortSignal; recursionLimit?: number }): Promise<RiskStateT> {
  const config = { configurable: { thread_id: o.runId }, recursionLimit: o.recursionLimit ?? 40, ...(o.signal ? { signal: o.signal } : {}) };
  if (graph.checkpointer) {
    const snap = await graph.getState(config);
    if (Object.keys(snap.values ?? {}).length > 0) {
      if (snap.next.length === 0) return snap.values as RiskStateT;
      return (await graph.invoke(null, config)) as RiskStateT;
    }
  }
  return (await graph.invoke({ runId: o.runId, input: o.input }, config)) as RiskStateT;
}
