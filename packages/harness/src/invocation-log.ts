import type { ToolResult } from "@marketpilot/contracts";

// 步骤去重（plan.md §3 #4）：被中断节点里已经执行过的工具调用，按确定性 stepId 去重，
// 重放时直接取第一次的结果，不重复打底座
export interface InvocationRecord {
  tool: string;
  argsHash: string;
  result: ToolResult;
  summary: string;
}

export interface InvocationLog {
  get(runId: string, stepId: string): Promise<InvocationRecord | undefined>;
  put(runId: string, stepId: string, record: InvocationRecord): Promise<void>;
}

export class InMemoryInvocationLog implements InvocationLog {
  private readonly m = new Map<string, InvocationRecord>();
  // 每个 stepId 实际执行了几次，测试用
  readonly executions = new Map<string, number>();

  async get(runId: string, stepId: string) {
    return this.m.get(`${runId}|${stepId}`);
  }

  async put(runId: string, stepId: string, record: InvocationRecord) {
    const key = `${runId}|${stepId}`;
    if (!this.m.has(key)) this.m.set(key, record);
    this.executions.set(key, (this.executions.get(key) ?? 0) + 1);
  }
}
