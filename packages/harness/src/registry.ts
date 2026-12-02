import type { EvidenceLevel, StageId } from "@marketpilot/contracts";
import type { z } from "zod";
import type { InvocationContext } from "./lifecycle.js";

// 工具注册表（design.md §能力层、§执行状态机 工具版本）

// read：只读；low_write：低风险写；high_write：高风险写（必须审批）
export type ToolRisk = "read" | "low_write" | "high_write";

// 一条结果要写进证据库的内容；等级由工具标注，模型不能改
export interface EvidenceDraft {
  level: EvidenceLevel;
  stage: StageId | null;
  summary: string;
  payload: unknown;
}

export interface ToolDefinition<A = unknown, R = unknown> {
  name: string;
  version: number;
  description: string;
  input: z.ZodType<A>;
  // 出参 schema：上游返回格式不对时当作瞬时错误
  output?: z.ZodType<R>;
  risk: ToolRisk;
  timeoutMs: number;
  idempotent: boolean;
  concurrencySafe: boolean;
  // 一次调用消耗多少预算（默认 1）
  cost?: number;
  // 顺序检查：有前置条件的工具先查前置证据；返回字符串表示不满足的原因
  precondition?: (args: A, ctx: InvocationContext) => string | null;
  // 步骤预期：按本次参数实例化、由代码校验；返回字符串表示不满足的原因
  expect?: (args: A, result: R) => string | null;
  execute: (args: A, signal: AbortSignal) => Promise<R>;
  // 结果写进证据库的方式；默认一条 L1 证据
  toEvidence?: (args: A, result: R) => EvidenceDraft[];
  // 给模型看的简短摘要
  summarize?: (args: A, result: R) => string;
}

// 运行时擦除泛型参数后的工具：注册表里每个工具的参数类型各不相同，只能在这里用 any；
// 参数在生命周期第 1 步用 zod 校验过才会传给 execute
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<any, any>;

export function fullName(t: { name: string; version: number }): string {
  return `${t.name}@v${t.version}`;
}

export class ToolRegistry {
  private readonly tools = new Map<string, AnyTool>();

  register(tool: AnyTool): this {
    const key = fullName(tool);
    if (this.tools.has(key)) throw new Error(`工具 ${key} 重复注册`);
    this.tools.set(key, tool);
    return this;
  }

  // 按 name@vN 取；只给 name 时取最高版本
  get(name: string): AnyTool | undefined {
    if (name.includes("@")) return this.tools.get(name);
    let best: AnyTool | undefined;
    for (const t of this.tools.values()) {
      if (t.name === name && (!best || t.version > best.version)) best = t;
    }
    return best;
  }

  list(): AnyTool[] {
    return [...this.tools.values()];
  }

  // checkpoint 里记录的工具清单版本
  manifest(): string[] {
    return this.list().map(fullName).sort();
  }
}
