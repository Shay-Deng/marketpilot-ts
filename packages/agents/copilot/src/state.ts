import { Annotation } from "@langchain/langgraph";
import type {
  AwardCatalogEntry,
  CampaignSpec,
  CommandResult,
  CopilotInput,
  CopilotIntent,
  CopilotResult,
  PreparedCommand,
  SimulationReport,
  StrategyDraft,
  ValidationReport,
} from "./types.js";
import type { ExtractArgs } from "./schemas.js";

// Copilot 图的 State（design.md §Agent① 流程；plan-phase2.md M11）。全部"后写覆盖"，列表字段整体替换

const last = <T>(init: () => T) => Annotation<T>({ reducer: (_a, b) => b, default: init });

export const CopilotState = Annotation.Root({
  runId: Annotation<string>,
  input: Annotation<CopilotInput>,
  // 反问的回答（按轮次）
  answers: last<string[]>(() => []),
  askRounds: last<number>(() => 0),
  extraction: last<ExtractArgs | null>(() => null),
  intent: last<CopilotIntent | null>(() => null),
  spec: last<CampaignSpec | null>(() => null),
  // 缺的关键字段（代码判断，不是模型判断）
  missing: last<string[]>(() => []),
  questions: last<string[]>(() => []),
  catalog: last<AwardCatalogEntry[]>(() => []),
  draft: last<StrategyDraft | null>(() => null),
  validation: last<ValidationReport | null>(() => null),
  // 每一轮校验的报错键（规则:代码:位置），收敛保护用
  issueHistory: last<string[][]>(() => []),
  rounds: last<number>(() => 0),
  // 审批人"改参数"的意见
  feedback: last<string[]>(() => []),
  revisions: last<number>(() => 0),
  simulation: last<SimulationReport | null>(() => null),
  prepared: last<PreparedCommand | null>(() => null),
  dryRun: last<CommandResult | null>(() => null),
  approver: last<string | null>(() => null),
  ticket: last<string | null>(() => null),
  command: last<CommandResult | null>(() => null),
  readback: last<{ consistent: boolean; diffs: string[] } | null>(() => null),
  // 结束时填；有值就走到 finalize
  stop: last<{ outcome: CopilotResult["outcome"]; message: string } | null>(() => null),
  result: last<CopilotResult | null>(() => null),
  steps: last<number>(() => 0),
});

export type CopilotStateT = typeof CopilotState.State;
export type CopilotUpdate = typeof CopilotState.Update;
