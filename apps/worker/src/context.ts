import { AsyncLocalStorage } from "node:async_hooks";

// 请求上下文（design.md §QPS 500→800：多用户不串台）：用 AsyncLocalStorage 传 runId / traceId，
// 禁止模块级可变全局变量。日志自动带上当前上下文

export interface RunContext {
  runId?: string;
  traceId?: string;
  worker?: string;
}

export const runContext = new AsyncLocalStorage<RunContext>();

export function log(msg: string, extra: Record<string, unknown> = {}): void {
  const line = { at: new Date().toISOString(), msg, ...runContext.getStore(), ...extra };
  console.log(JSON.stringify(line));
}
