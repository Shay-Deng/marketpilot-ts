import { Command } from "@langchain/langgraph";
import { type CopilotInterrupt, type CopilotResume, type CopilotRunInput, CopilotInterrupt as InterruptSchema } from "@marketpilot/contracts";
import type { CopilotGraph } from "./graph.js";
import type { CopilotStateT } from "./state.js";

// 运行 / 继续一次 Copilot（thread_id = runId）。
// 图在反问或审批处停下（interrupt）：返回 interrupt，由 worker 把 run 挂起；人回复后带 resume 再调一次，从断点继续

export interface RunCopilotOptions {
  runId: string;
  input: CopilotRunInput;
  // 人的回复：回答反问或审批决定
  resume?: CopilotResume;
  signal?: AbortSignal;
  recursionLimit?: number;
}

export interface CopilotRunOutcome {
  state: CopilotStateT;
  // 非空表示停在反问或审批，等人
  interrupt: CopilotInterrupt | null;
}

type Snapshot = Awaited<ReturnType<CopilotGraph["getState"]>>;

function pendingInterrupt(snap: Snapshot): CopilotInterrupt | null {
  for (const t of snap.tasks ?? []) {
    for (const i of t.interrupts ?? []) {
      const v = InterruptSchema.safeParse(i.value);
      if (v.success) return v.data;
    }
  }
  return null;
}

export async function runCopilot(graph: CopilotGraph, o: RunCopilotOptions): Promise<CopilotRunOutcome> {
  const config = {
    configurable: { thread_id: o.runId },
    recursionLimit: o.recursionLimit ?? 60,
    ...(o.signal ? { signal: o.signal } : {}),
  };
  const snap = await graph.getState(config);
  const started = Object.keys(snap.values ?? {}).length > 0;
  if (!started) {
    await graph.invoke({ runId: o.runId, input: o.input }, config);
  } else if (snap.next.length > 0) {
    const waiting = pendingInterrupt(snap);
    if (waiting) {
      // 还在等人：没有回复就原样返回
      if (!o.resume) return { state: snap.values as CopilotStateT, interrupt: waiting };
      await graph.invoke(new Command({ resume: o.resume }), config);
    } else {
      // 中途被打断（worker 重启、租约接管）：从最后一个 checkpoint 继续
      await graph.invoke(null, config);
    }
  }
  const after = await graph.getState(config);
  return { state: after.values as CopilotStateT, interrupt: after.next.length > 0 ? pendingInterrupt(after) : null };
}
