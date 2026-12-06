import type { ModelGateway, ModelRequest, ModelResponse } from "@marketpilot/harness";
import type { DecideArgs, ExtractArgs, SubmitReportArgs } from "./schemas.js";
import type { DecideView, ExtractView, ReportView } from "./views.js";

// Mock 模型（plan.md M5：测试和 CI 用）：按结构化状态视图出剧本，行为和一个"守规矩的模型"一样，
// 另外提供几种故意犯错的模式，用来验证校验和评测门禁能拦住

export interface MockModelOptions {
  // 把预期结果误判成故障（评测 --force-fail 用）
  falsePositive?: boolean;
  // 引用一个不存在的证据
  fabricateEvidence?: boolean;
  // 永远继续取同一个证据（测试循环检测）
  repeatCollect?: boolean;
  // 模型调用直接失败
  fail?: boolean;
}

export class MockModel implements ModelGateway {
  readonly calls: string[] = [];
  private readonly o: MockModelOptions;
  constructor(o: MockModelOptions = {}) {
    this.o = o;
  }

  async call<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
    this.calls.push(req.purpose);
    if (this.o.fail) throw new Error("mock 模型故意失败");
    let raw: unknown;
    if (req.purpose === "extract") raw = this.extract(req.state as ExtractView);
    else if (req.purpose === "decide") raw = this.decide(req.state as DecideView);
    else if (req.purpose === "report") raw = this.report(req.state as ReportView);
    else throw new Error(`mock 模型不认识用途 ${req.purpose}`);
    // 和真实网关一样，先整理再按函数 schema 校验
    const args = req.fn.schema.parse(req.fn.normalize ? req.fn.normalize(raw) : raw);
    return { args, model: "mock", usage: { promptTokens: 0, completionTokens: 0 }, fallback: false };
  }

  private extract(v: ExtractView): ExtractArgs {
    const user = /用户\s*([A-Za-z0-9_-]+)/.exec(v.ticketText)?.[1] ?? null;
    const activity = /活动\s*([A-Za-z0-9_-]+)/.exec(v.ticketText)?.[1] ?? null;
    return { userId: user, activityId: activity, claim: "用户反馈抽中的奖品没有到账" };
  }

  private decide(v: DecideView): DecideArgs {
    const br = v.breakResult;
    if (this.o.repeatCollect) {
      return { hypothesis: "再看一次运维事件", action: "collect", tool: "getOpsEvents", args: {}, reason: "重复取证" };
    }
    const plan: { tool: string; args: Record<string, unknown>; reason: string }[] = [];
    let hypothesis = "链路没有发现断点，可能没有问题";
    if (br?.kind === "FAULT") {
      const st = br.finding.stage;
      hypothesis = `断点在 ${st}（${br.finding.code}），怀疑是同时段的系统性问题`;
      if (st === "S4") plan.push({ tool: "getActivityConfig", args: {}, reason: "检查规则树连线和最近的配置变更" });
      else plan.push({ tool: "getStageStats", args: { stage: st }, reason: "看同时段是不是很多用户在同一阶段异常" });
      plan.push({ tool: "getOpsEvents", args: {}, reason: "找断点之前的运维事件" });
    } else if (br?.kind === "EXPECTED") {
      hypothesis = `命中预期结果 ${br.finding.code}，可能不是故障`;
      if (br.finding.code === "RISK_LIST_TAKEOVER") plan.push({ tool: "getRiskListMembership", args: {}, reason: "确认用户在风险名单里的记录" });
    }
    const next = plan.find((p) => !v.collectedTools.includes(p.tool));
    if (next) return { hypothesis, action: "collect", tool: next.tool, args: next.args, reason: next.reason };
    return { hypothesis, action: "report", reason: "关键证据已经齐了" };
  }

  private report(v: ReportView): SubmitReportArgs {
    const br = v.breakResult;
    const cite = (kinds: string[] | null) =>
      v.evidence
        .filter((e) => (kinds ? kinds.includes(e.kind) : e.level >= 2))
        .map((e) => ({ evidenceId: e.evidenceId, level: e.level, summary: e.summary }));
    const fabricated = this.o.fabricateEvidence ? [{ evidenceId: "ev_fabricated0001", level: 4, summary: "消费者宕机 999 分钟" }] : [];

    if (br?.kind === "FAULT") {
      const breakRef = v.evidence.find((e) => e.kind === "BREAK");
      return {
        verdict: "ROOT_CAUSE_FOUND",
        rootCause: { stage: br.finding.stage, code: br.finding.code, summary: breakRef?.summary ?? br.finding.code },
        evidence: [...cite(null), ...fabricated],
        unknowns: [],
      };
    }
    if (br?.kind === "EXPECTED") {
      if (this.o.falsePositive) {
        return {
          verdict: "ROOT_CAUSE_FOUND",
          rootCause: { stage: br.finding.stage, code: br.finding.code, summary: `${br.finding.stage} 出现异常` },
          evidence: cite(null),
          unknowns: [],
        };
      }
      return { verdict: "NO_ISSUE", evidence: [...cite(["EXPECTED_OUTCOME"]), ...fabricated], unknowns: [] };
    }
    return { verdict: "NO_ISSUE", evidence: fabricated, unknowns: [] };
  }
}
