import { type AnyTool, fullName, type ToolRisk } from "./registry.js";

// 权限：三层，全是代码判断（design.md §权限）
// 使用者 RBAC ∩ Agent 工具集 ∩ 工具风险等级

export type Role = "viewer" | "support" | "operator" | "admin";

// 每个角色能用的最高风险等级
const ROLE_RISKS: Record<Role, readonly ToolRisk[]> = {
  viewer: ["read"],
  support: ["read"],
  operator: ["read", "low_write"],
  admin: ["read", "low_write", "high_write"],
};

export interface Actor {
  userId: string;
  roles: Role[];
}

export interface PermissionContext {
  actor: Actor;
  // 当前 Agent 的工具集（工具名，不带版本）
  agentTools: readonly string[];
}

export function checkPermission(tool: AnyTool, ctx: PermissionContext): string | null {
  if (!ctx.agentTools.includes(tool.name)) return `当前 Agent 的工具集里没有 ${fullName(tool)}`;
  const allowed = ctx.actor.roles.some((r) => ROLE_RISKS[r].includes(tool.risk));
  if (!allowed) return `角色 ${ctx.actor.roles.join(",") || "无"} 无权使用风险等级为 ${tool.risk} 的工具 ${fullName(tool)}`;
  return null;
}

// 只把过滤后的工具给模型看：模型看不到的工具就调不了
export function filterToolsFor(tools: AnyTool[], ctx: PermissionContext): AnyTool[] {
  return tools.filter((t) => checkPermission(t, ctx) === null);
}
