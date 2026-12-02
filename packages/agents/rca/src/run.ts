import type { RcaGraph } from "./graph.js";
import type { RcaInput, RcaStateT } from "./state.js";

// 运行一次 RCA：thread_id 就是 runId。已有 checkpoint 时从断点继续（design.md §断点恢复）

export interface RunRcaOptions {
  runId: string;
  input: RcaInput;
  signal?: AbortSignal;
  // 图的超步上限：8 轮决策 × 2 + 固定节点 + 一次重写，40 足够
  recursionLimit?: number;
}

export async function runRca(graph: RcaGraph, o: RunRcaOptions): Promise<RcaStateT> {
  const config = {
    configurable: { thread_id: o.runId },
    recursionLimit: o.recursionLimit ?? 40,
    ...(o.signal ? { signal: o.signal } : {}),
  };
  if (graph.checkpointer) {
    const snap = await graph.getState(config);
    const started = Object.keys(snap.values ?? {}).length > 0;
    if (started) {
      // 已经跑完：直接返回最终状态
      if (snap.next.length === 0) return snap.values as RcaStateT;
      // 中途被打断：传 null 从最后一个 checkpoint 继续
      return (await graph.invoke(null, config)) as RcaStateT;
    }
  }
  return (await graph.invoke({ runId: o.runId, input: o.input }, config)) as RcaStateT;
}
