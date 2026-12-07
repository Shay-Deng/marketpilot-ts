import type { TicketCategory, TicketExtract, TriageSignals } from "@marketpilot/contracts";
import { extractTicket, type ModelGateway } from "@marketpilot/harness";
import { categoryLabel, isSuspicious, mergeSignals, ruleLabel } from "./classify.js";

// 一张工单的分诊（design §工作流③ 分诊）：类别 + 规则 + 隔离抽取，代码合并
//   抽取结果随工单往后传：结果不对的工单进 RCA 时直接用，不再抽第二遍

export interface TriageInput {
  // 给抽取节点的工单全文（"用户 X 在活动 Y 反馈：……"）
  ticketText: string;
  // 用户自己写的内容（规则只看它）
  content: string;
  category: TicketCategory;
  fromDrawRecord: boolean;
}

export interface TriageOutcome {
  signals: TriageSignals;
  extract: TicketExtract | null;
  model: string | null;
}

export async function triageTicket(model: ModelGateway | null, t: TriageInput, signal?: AbortSignal): Promise<TriageOutcome> {
  let extract: TicketExtract | null = null;
  let modelName: string | null = null;
  let modelError: string | null = null;
  if (model) {
    try {
      const r = await extractTicket(model, t.ticketText, signal);
      extract = r.extract;
      modelName = r.model;
    } catch (err) {
      modelError = err instanceof Error ? err.message : String(err);
    }
  } else modelError = "没有可用的模型";
  const signals = mergeSignals({
    category: categoryLabel(t.category),
    rule: ruleLabel(t.content, t.fromDrawRecord),
    model: extract?.label ?? null,
    modelError,
    suspicious: isSuspicious(t.content),
  });
  return { signals, extract, model: modelName };
}
