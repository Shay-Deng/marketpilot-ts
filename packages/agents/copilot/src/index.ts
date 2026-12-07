// @marketpilot/agents-copilot：活动配置 Copilot（design.md §Agent①；plan-phase2.md M11）
export { buildCopilotGraph, compileCopilotGraph, type CopilotDeps, type CopilotGraph, type CopilotLimits, DEFAULT_COPILOT_LIMITS } from "./graph.js";
export { CopilotMockModel, type CopilotMockOptions } from "./mock-model.js";
export { type CopilotRunOutcome, runCopilot, type RunCopilotOptions } from "./run.js";
export { EXTRACT_FN, ExtractArgs, GENERATE_FN, REVIEW_FN } from "./schemas.js";
export { CopilotState, type CopilotStateT } from "./state.js";
