// 真实底座（大营销）的端口实现：调用 Java agent-adapter（design.md §底座适配层）
export { AgentAdapterClient, type AgentAdapterConfig } from "./client.js";
export { type BigMarketCommandResult, BigMarketCommandPort } from "./command-port.js";
export { type AdapterHealth, BigMarketOps, type InjectResult, type RaffleOrderPage } from "./ops.js";
export { createBigMarketReadPort } from "./read-port.js";
export { canonicalJson, issueTicket, payloadHash, signTicket, type TicketClaims } from "./ticket.js";
export {
  type AwardExtras,
  BaseConfigRows,
  type BaseConfigIds,
  baseRowsToDraft,
  baseTreeId,
  draftToBaseRows,
  EMPTY_BLACKLIST_PLACEHOLDER,
  fromBaseDateTime,
  toBaseDateTime,
} from "./copilot/config-rows.js";
export {
  averageDraws,
  type CampaignBehavior,
  runTree,
  simulateCampaign,
  simulateOutcomes,
  type SimulateOptions,
  type StageOneResult,
  type TreeOutcome,
} from "./copilot/raffle-sim.js";
export {
  BigMarketCopilotPort,
  InMemoryCopilotPort,
  prepareAddStockWith,
  prepareExtendEndWith,
  prepareSubmitWith,
  stableStringify,
} from "./copilot/port.js";
export { BigMarketAcquisitionPort, BigMarketRiskBatchPort, BigMarketRiskSignalPort } from "./risk/port.js";
