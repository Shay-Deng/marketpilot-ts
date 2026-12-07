import type { AwardCatalogEntry, CampaignSpec, StrategyDraft, ValidationIssue } from "@marketpilot/contracts";
import type { ModelGateway, ModelRequest, ModelResponse } from "@marketpilot/harness";
import type { ExtractArgs, ReviewArgs } from "./schemas.js";

// Copilot 的 Mock 模型（测试、CI、评测用）：按结构化视图出剧本，行为和"守规矩的模型"一样；
// 另有两种故意犯错的模式，验证校验循环和收敛保护

export interface CopilotMockOptions {
  // 第一版草案非兜底奖品概率之和超过 1，第二版改对（验证"校验 → 修改"循环）
  badFirstDraft?: boolean;
  // 每一版都犯同一个错（验证收敛保护）
  stubborn?: boolean;
}

interface ExtractView {
  request: string;
  answers: string[];
  now: string;
}
interface GenerateView {
  spec: CampaignSpec;
  catalog: AwardCatalogEntry[];
  previous: StrategyDraft | null;
  issues: ValidationIssue[];
  feedback: string[];
  round: number;
}

// 上海时间的某天 0 点 → UTC ISO
const shanghaiMidnight = (y: string, m: string, d: string) => new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)) - 8 * 3600_000).toISOString().replace(".000Z", "Z");

// Mock 假定的奖品单份成本（分）：真实模型从运营给的奖品价值里取
const MOCK_COST: Record<number, number> = { 102: 500, 103: 1000, 104: 2000, 105: 5000, 106: 3000, 107: 4000, 108: 8000, 109: 10000 };

export class CopilotMockModel implements ModelGateway {
  readonly calls: string[] = [];
  private readonly o: CopilotMockOptions;
  constructor(o: CopilotMockOptions = {}) {
    this.o = o;
  }

  async call<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
    this.calls.push(req.purpose);
    let raw: unknown;
    if (req.purpose === "copilot_extract") raw = this.extract(req.state as ExtractView);
    else if (req.purpose === "copilot_generate") raw = this.generate(req.state as GenerateView);
    else if (req.purpose === "copilot_review") raw = { concerns: [] } satisfies ReviewArgs;
    else throw new Error(`Copilot mock 模型不认识用途 ${req.purpose}`);
    const args = req.fn.schema.parse(req.fn.normalize ? req.fn.normalize(raw) : raw);
    return { args, model: "mock", usage: { promptTokens: 0, completionTokens: 0 }, fallback: false };
  }

  private extract(v: ExtractView): ExtractArgs {
    const t = [v.request, ...v.answers].join("\n");
    const num = (re: RegExp) => {
      const m = re.exec(t);
      return m ? Number(m[1]) * (m[2] ? 10_000 : 1) : null;
    };
    const intent = /补库存|加库存|补货/.test(t)
      ? "ADD_STOCK"
      : /延期|延长/.test(t)
        ? "EXTEND_END"
        : /改概率|调概率|调高|调低|换奖品|改规则/.test(t) || (/活动\s*\d{5,}/.test(t) && /概率/.test(t))
          ? "MODIFY_RUNNING"
          : "CREATE";
    const dates = [...t.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)].map((m) => shanghaiMidnight(m[1]!, m[2]!, m[3]!));
    const budget = num(/预算\s*(\d+(?:\.\d+)?)\s*(万)?/);
    return {
      intent,
      activityId: num(/活动\s*(\d{5,})/),
      spec: {
        name: /「(.+?)」/.exec(t)?.[1] ?? null,
        budgetFen: budget === null ? null : Math.round(budget * 100),
        beginAt: intent === "CREATE" ? (dates[0] ?? null) : null,
        endAt: intent === "CREATE" ? (dates[1] ?? null) : null,
        expectedParticipants: num(/(\d+(?:\.\d+)?)\s*(万)?\s*人/),
        maxDrawsPerUser: num(/每人(?:最多)?\s*(\d+)\s*次/),
        avgDrawsPerUser: num(/平均\s*(\d+(?:\.\d+)?)\s*次/),
        targetWinRate: null,
        prizes: [],
        audienceNotes: [],
      },
      awardId: num(/奖品\s*(\d{3})/),
      add: num(/(\d+)\s*份/),
      newEndAt: intent === "EXTEND_END" ? (dates[0] ?? null) : null,
      questions: [],
    };
  }

  private generate(v: GenerateView): StrategyDraft {
    const s = v.spec;
    const fallback = v.catalog.find((c) => c.randomCredit) ?? v.catalog[0]!;
    const prizes = v.catalog.filter((c) => c.awardId !== fallback.awardId && MOCK_COST[c.awardId] !== undefined).slice(0, 3);
    // 兜底积分的上限：让"每次都拿到兜底"的最坏成本不超过预算的 60%
    const fbMax = Math.max(1, Math.min(100, Math.floor((s.budgetFen * 0.6) / (s.expectedParticipants * s.maxDrawsPerUser))));
    const rates = [0.05, 0.03, 0.01].slice(0, prizes.length);
    // 故意犯错：第一档奖品概率给成 0.97，非兜底奖品之和超过 1（代码补不了兜底，只能报 RATE_SUM 让模型改）
    const wrong = this.o.stubborn || (this.o.badFirstDraft && v.round === 1);
    if (wrong && rates.length) rates[0] = 0.97;
    const lock = s.maxDrawsPerUser >= 3;
    const awards: StrategyDraft["awards"] = prizes.map((p, i) => {
      const cost = MOCK_COST[p.awardId]!;
      return {
        awardId: p.awardId,
        title: p.desc.slice(0, 20) || `奖品 ${p.awardId}`,
        stock: Math.max(1, Math.floor((s.budgetFen * 0.35) / prizes.length / cost)),
        rate: rates[i]!,
        treeId: lock && i === prizes.length - 1 ? "lock3" : "base",
        costFen: { minFen: cost, maxFen: cost },
        highValue: i === prizes.length - 1,
      };
    });
    const fbRate = wrong ? 0.1 : Number((1 - rates.reduce((a, b) => a + b, 0)).toFixed(4));
    const luck = { key: "RULE_LUCK_AWARD" as const, fallback: { awardId: fallback.awardId, creditMin: 1, creditMax: fbMax } };
    return {
      name: s.name,
      description: `${s.name}：积分抽奖`.slice(0, 128),
      beginAt: s.beginAt,
      endAt: s.endAt,
      skus: [{ draws: 1, priceCredits: 10, stock: s.expectedParticipants * s.maxDrawsPerUser }],
      awards: [
        { awardId: fallback.awardId, title: "随机积分", stock: s.expectedParticipants * s.maxDrawsPerUser, rate: fbRate, treeId: "base", costFen: { minFen: 1, maxFen: fbMax }, highValue: false },
        ...awards,
      ],
      trees: [
        { treeId: "base", root: "RULE_STOCK", nodes: [{ key: "RULE_STOCK" }, luck], edges: [{ from: "RULE_STOCK", to: "RULE_LUCK_AWARD", when: "ALLOW" }] },
        ...(lock
          ? [
              {
                treeId: "lock3",
                root: "RULE_LOCK" as const,
                nodes: [{ key: "RULE_LOCK" as const, lockCount: 3 }, { key: "RULE_STOCK" as const }, luck],
                edges: [
                  { from: "RULE_LOCK" as const, to: "RULE_STOCK" as const, when: "ALLOW" as const },
                  { from: "RULE_LOCK" as const, to: "RULE_LUCK_AWARD" as const, when: "TAKE_OVER" as const },
                  { from: "RULE_STOCK" as const, to: "RULE_LUCK_AWARD" as const, when: "ALLOW" as const },
                ],
              },
            ]
          : []),
      ],
      weightTiers: [],
      blacklist: { awardId: fallback.awardId, userIds: [] },
    };
  }
}
