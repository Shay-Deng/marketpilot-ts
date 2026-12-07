// 统一从 contracts 取类型，图里少写一层路径
export type {
  AwardCatalogEntry,
  CampaignSpec,
  CommandResult,
  CopilotIntent,
  CopilotResult,
  PreparedCommand,
  SimulationReport,
  StrategyDraft,
  ValidationReport,
} from "@marketpilot/contracts";
export type { CopilotRunInput as CopilotInput } from "@marketpilot/contracts";
