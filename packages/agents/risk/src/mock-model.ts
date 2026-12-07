import type { ModelGateway, ModelRequest, ModelResponse } from "@marketpilot/harness";
import type { EvidenceView, HypothesizeArgs, ReportArgs, RiskView } from "./schemas.js";

// 研判的 Mock 模型（测试和 CI 用）：按代码算好的证据指向走一套固定策略，演示"假设 ⇄ 取证 → 报告"的流程。
//   good：先补证据（中奖率偏高查配置变更、有团伙查团伙、拉新批次查报备计划），再按指向下结论
//   overreach：不管证据，一律判团伙换号（测输出校验能不能拦住）
//   fabricate：引用不存在的证据（测引用校验）
export class RiskMockModel implements ModelGateway {
  private readonly mode: "good" | "overreach" | "fabricate";
  constructor(mode: "good" | "overreach" | "fabricate" = "good") {
    this.mode = mode;
  }

  async call<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
    const v = req.state as RiskView;
    let raw: HypothesizeArgs | ReportArgs;
    if (req.purpose === "risk-hypothesize") raw = this.hypothesize(v);
    else if (req.purpose === "risk-report") raw = this.report(v);
    else throw new Error(`mock 模型不认识用途 ${req.purpose}`);
    const args = req.fn.schema.parse(raw) as T;
    return { args, model: "mock", usage: { promptTokens: 0, completionTokens: 0 }, fallback: false };
  }

  private hypothesize(v: RiskView): HypothesizeArgs {
    const has = (t: string, d?: string) => v.evidence.some((e) => e.type === t && (!d || e.direction === d));
    const called = (name: string) => v.calledTools.some((c) => c.startsWith(name));
    const gang = v.evidence.find((e) => e.type === "GANG_LINK" && typeof e.metrics["topGang"] === "string");
    const planned = v.evidence.some((e) => e.type === "ACQUISITION" && Number(e.metrics["planShare"] ?? 0) >= 0.5);
    const hypotheses: HypothesizeArgs["hypotheses"] = [];
    if (has("WIN_RATE", "SUSPICIOUS")) hypotheses.push({ verdict: "CONFIG_LOOPHOLE", why: "批次高价值中奖率显著偏高", needs: "配置变更" });
    if (has("GANG_LINK", "SUSPICIOUS")) hypotheses.push({ verdict: "GANG_REENTRY", why: "批次被关联到中台团伙", needs: "团伙概况" });
    if (planned) hypotheses.push({ verdict: has("ACQUISITION", "SUSPICIOUS") ? "ACQUISITION_FRAUD" : "ACQUISITION_NORMAL", why: "批次在报备的拉新计划里", needs: "报备计划" });
    if (hypotheses.length === 0) hypotheses.push({ verdict: "INCONCLUSIVE", why: "没有指向作弊的群体证据", needs: "无" });
    let next: HypothesizeArgs["next"] = null;
    if (this.mode === "good" && v.roundsLeft > 0) {
      if (has("WIN_RATE", "SUSPICIOUS") && !called("queryConfigChanges")) next = { tool: "queryConfigChanges", args: {}, expect: "时间窗前后有改概率或权重档位的变更" };
      else if (gang && !called("queryGang")) next = { tool: "queryGang", args: { gangId: String(gang.metrics["topGang"]) }, expect: "团伙是老团伙且仍活跃" };
      else if (planned && !called("queryAcquisitionPlans")) next = { tool: "queryAcquisitionPlans", args: {}, expect: "批次所属的计划在时间窗内" };
    }
    return { hypotheses, next };
  }

  private report(v: RiskView): ReportArgs {
    const ev = v.evidence;
    const pick = (f: (e: EvidenceView) => boolean) => ev.filter(f).map((e) => e.evidenceId);
    if (this.mode === "fabricate") return { verdict: "GANG_REENTRY", evidenceIds: ["ev_doesnotexist01"], actions: ["ADD_TO_RISK_LIST"], unknowns: [], summary: "团伙换号，证据确凿。" };
    if (this.mode === "overreach") return { verdict: "GANG_REENTRY", evidenceIds: pick(() => true).slice(0, 12), actions: ["ADD_TO_RISK_LIST"], unknowns: [], summary: "判为团伙换号。" };
    const sus = ev.filter((e) => e.direction === "SUSPICIOUS");
    const acq = ev.find((e) => e.type === "ACQUISITION" && Number(e.metrics["planShare"] ?? 0) >= 0.5);
    const win = ev.find((e) => e.type === "WIN_RATE" && e.direction === "SUSPICIOUS");
    const summaryOf = (ids: string[]) => ev.filter((e) => ids.includes(e.evidenceId)).map((e) => e.summary).join("；").slice(0, 500);
    if (win) {
      const ids = pick((e) => e.direction === "SUSPICIOUS" && ["WIN_RATE", "CONFIG", "DEVICE", "TIMING"].includes(e.type));
      return { verdict: "CONFIG_LOOPHOLE", evidenceIds: ids, actions: ["LINK_RCA"], unknowns: [], summary: summaryOf(ids) };
    }
    if (acq) {
      if (acq.direction === "SUSPICIOUS") {
        const ids = [acq.evidenceId, ...pick((e) => e.direction === "SUSPICIOUS" && e.evidenceId !== acq.evidenceId && e.type !== "NETWORK")];
        return { verdict: "ACQUISITION_FRAUD", evidenceIds: ids, actions: ["ADD_TO_RISK_LIST"], unknowns: [], summary: summaryOf(ids) };
      }
      if (acq.direction === "BENIGN") {
        const ids = [acq.evidenceId, ...pick((e) => e.direction === "BENIGN" && e.evidenceId !== acq.evidenceId)];
        return { verdict: "ACQUISITION_NORMAL", evidenceIds: ids, actions: [], unknowns: [], summary: summaryOf(ids) };
      }
    }
    const susTypes = new Set(sus.filter((e) => e.type !== "NETWORK").map((e) => e.type));
    if (susTypes.size >= 3) {
      const ids = sus.map((e) => e.evidenceId);
      return { verdict: "GANG_REENTRY", evidenceIds: ids, actions: ["ADD_TO_RISK_LIST"], unknowns: [], summary: summaryOf(ids) };
    }
    const ids = pick((e) => e.direction === "BENIGN");
    return { verdict: "INCONCLUSIVE", evidenceIds: ids, actions: [], unknowns: ["没有足够的群体证据，只观察"], summary: summaryOf(ids) || "证据不足，只观察" };
  }
}
