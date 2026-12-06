import { type ActivityConfigResult, type OpsEvent, STAGE_NAMES, type StageStatsResult } from "@marketpilot/contracts";
import type { EvidenceDraft } from "@marketpilot/harness";
import {
  type BreakResult,
  checkRuleTree,
  correlateChanges,
  treeScope,
  isCorrelatedStageAnomaly,
  type Ontology,
} from "@marketpilot/operators";
import type { EvidenceKind } from "./state.js";

// 由算子产生的高等级证据（plan.md §3 #6）：等级全部由代码判定，模型不参与

export interface DerivedEvidence {
  kind: EvidenceKind;
  // 产生它的算子名
  source: string;
  draft: EvidenceDraft;
}

// 断点 → L2 BREAK；预期结果 → L3 EXPECTED_OUTCOME（本体规则 + 对应业务记录，两源吻合）；无断点 → L1
export function breakEvidence(br: BreakResult): DerivedEvidence {
  const source = "operator:findFirstBreak@v1";
  if (br.kind === "FAULT") {
    const f = br.finding;
    return {
      kind: "BREAK",
      source,
      draft: {
        level: 2,
        stage: f.stage,
        summary: `${f.stage} ${STAGE_NAMES[f.stage]}断点 ${f.code}：${f.detail}`,
        payload: { kind: "BREAK", ...f, otherFindings: br.otherFindings.map((o) => ({ stage: o.stage, code: o.code, detail: o.detail })) },
      },
    };
  }
  if (br.kind === "EXPECTED") {
    const f = br.finding;
    return {
      kind: "EXPECTED_OUTCOME",
      source,
      draft: {
        level: 3,
        stage: f.stage,
        summary: `${f.stage} ${STAGE_NAMES[f.stage]}命中预期结果 ${f.code}：${f.detail}`,
        payload: { kind: "EXPECTED_OUTCOME", ...f },
      },
    };
  }
  return {
    kind: "NO_BREAK",
    source,
    draft: {
      level: 1,
      stage: null,
      summary: `按链路不变量逐段检查，没有发现断点${br.uncheckedStages.length ? `（未检查：${br.uncheckedStages.join("、")}）` : ""}`,
      payload: { kind: "NO_BREAK", uncheckedStages: br.uncheckedStages },
    },
  };
}

// 取证结果 → 多源关联证据
export function deriveFromCollected(
  tool: string,
  payload: unknown,
  br: BreakResult | null,
  collected: Record<string, unknown>,
  ontology: Ontology,
  // 断点那笔订单在规则树上走过的节点：规则树错配只看这次经过的树
  breakPath: string[] = [],
): DerivedEvidence[] {
  if (br?.kind !== "FAULT") return [];
  const f = br.finding;
  const out: DerivedEvidence[] = [];
  const trees = treeScope(breakPath);

  // 同时段同断点聚合达到阈值 → L3
  if (tool === "getStageStats") {
    const s = payload as StageStatsResult;
    if (s.stage === f.stage && isCorrelatedStageAnomaly(s, ontology.params.correlatedUsersMin)) {
      out.push({
        kind: "STAGE_STATS",
        source: "operator:isCorrelatedStageAnomaly@v1",
        draft: {
          level: 3,
          stage: f.stage,
          summary: `同时段 ${f.stage} 共 ${s.totalUsers} 名用户里有 ${s.anomalousUsers} 名出现同样异常（口径：${s.anomalyDefinition}），不是个例`,
          payload: { kind: "STAGE_STATS", breakCode: f.code, ...s },
        },
      });
    }
  }

  // 规则树静态检查发现缺陷 → L3
  if (tool === "getActivityConfig" && f.stage === "S4") {
    const cfg = payload as ActivityConfigResult;
    const defects = checkRuleTree(cfg.ruleTree, trees);
    if (defects.length > 0) {
      out.push({
        kind: "CONFIG_DEFECT",
        source: "operator:checkRuleTree@v1",
        draft: {
          level: 3,
          stage: "S4",
          summary: `规则树静态检查发现缺陷：${defects.map((d) => d.message).join("；")}`,
          payload: { kind: "CONFIG_DEFECT", breakCode: f.code, defects },
        },
      });
    }
  }

  // 变更早于断点且类型相关 → L4
  if (tool === "getOpsEvents" || tool === "getActivityConfig") {
    const events = (collected["getOpsEvents"] as { events: OpsEvent[] } | undefined)?.events ?? [];
    const changes = (collected["getActivityConfig"] as ActivityConfigResult | undefined)?.changes ?? [];
    for (const c of correlateChanges(f.code, f.at, events, changes, trees)) {
      out.push({
        kind: "CHANGE",
        source: "operator:correlateChanges@v1",
        draft: {
          level: 4,
          stage: f.stage,
          summary: `断点前的变更 ${c.ref}：${c.reason}`,
          payload: { kind: "CHANGE", breakCode: f.code, breakAt: f.at, ref: c.ref, changeKind: c.kind, at: c.at, reason: c.reason },
        },
      });
    }
  }
  return out;
}
