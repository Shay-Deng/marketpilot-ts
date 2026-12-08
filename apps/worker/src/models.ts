import { CopilotMockModel } from "@marketpilot/agents-copilot";
import { FaqMockModel } from "@marketpilot/rules-qa";
import { MockModel } from "@marketpilot/agents-rca";
import { endpointsFromEnv, type ModelGateway, OpenAiCompatibleGateway } from "@marketpilot/harness";
import type pg from "pg";

// 模型选择与每日预算（plan.md M8 演示防护）：
// 配了 MODEL_* 用真实模型，否则用 Mock；每次调用按 usage 记账，当日花费达到 DAILY_MODEL_BUDGET_USD 就拒绝

export interface PriceTable {
  // 每 1k token 的美元价格
  inputPer1k: number;
  outputPer1k: number;
}

export class ModelLedger {
  private readonly pool: pg.Pool;
  private readonly price: PriceTable;
  readonly dailyBudgetUsd: number | null;
  private spent = 0;
  private refreshedAt = 0;

  constructor(pool: pg.Pool, price: PriceTable, dailyBudgetUsd: number | null) {
    this.pool = pool;
    this.price = price;
    this.dailyBudgetUsd = dailyBudgetUsd;
  }

  static fromEnv(pool: pg.Pool, env: Record<string, string | undefined>): ModelLedger {
    const num = (k: string) => (env[k] !== undefined && env[k] !== "" ? Number(env[k]) : null);
    return new ModelLedger(pool, { inputPer1k: num("MODEL_PRICE_INPUT_PER_1K") ?? 0, outputPer1k: num("MODEL_PRICE_OUTPUT_PER_1K") ?? 0 }, num("DAILY_MODEL_BUDGET_USD"));
  }

  // 一次调用的美元成本（trace 里的成本也用它算）
  cost = (u: { promptTokens: number; completionTokens: number }): number =>
    (u.promptTokens / 1000) * this.price.inputPer1k + (u.completionTokens / 1000) * this.price.outputPer1k;

  async record(runId: string | null, u: { model: string; purpose: string; promptTokens: number; completionTokens: number }): Promise<void> {
    const cost = this.cost(u);
    this.spent += cost;
    await this.pool.query("INSERT INTO model_usage (run_id, model, purpose, prompt_tokens, completion_tokens, cost_usd) VALUES ($1,$2,$3,$4,$5,$6)", [
      runId,
      u.model,
      u.purpose,
      u.promptTokens,
      u.completionTokens,
      cost,
    ]);
  }

  // 今日花费（UTC 自然日），最多 30 秒刷新一次
  async spentToday(force = false): Promise<number> {
    if (force || Date.now() - this.refreshedAt > 30_000) {
      const r = await this.pool.query<{ s: string | null }>("SELECT sum(cost_usd) AS s FROM model_usage WHERE at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'");
      this.spent = Number(r.rows[0]?.s ?? 0);
      this.refreshedAt = Date.now();
    }
    return this.spent;
  }

  // 同步守卫：用最近一次刷新的值
  guard = (): string | null =>
    this.dailyBudgetUsd !== null && this.spent >= this.dailyBudgetUsd ? "今日演示的模型额度已用完，请明天再来（或联系作者调高额度）" : null;

  async exhausted(): Promise<boolean> {
    await this.spentToday();
    return this.guard() !== null;
  }
}

export function createModelFactory(env: Record<string, string | undefined>, ledger: ModelLedger): { name: string; modelFor: (runId: string, agent?: string) => ModelGateway } {
  const eps = endpointsFromEnv(env);
  if (!eps) {
    // 没配模型 key 时用 Mock；MOCK_MODEL_DELAY_MS 让演示时能看清每一步（也方便验收 SIGTERM 接手）
    const delayMs = Number(env["MOCK_MODEL_DELAY_MS"] ?? 0);
    // Copilot 用自己的 Mock（按规则解析需求、套模板出方案）
    const mock = (agent?: string): ModelGateway =>
      agent === "copilot" ? new CopilotMockModel() : agent === "faq" ? new FaqMockModel() : new MockModel();
    return { name: "mock", modelFor: (_runId, agent) => (delayMs > 0 ? delayed(mock(agent), delayMs) : mock(agent)) };
  }
  return {
    name: eps.primary.model,
    modelFor: (runId) =>
      new OpenAiCompatibleGateway({
        primary: eps.primary,
        fallback: eps.fallback,
        timeoutMs: Number(env["MODEL_TIMEOUT_MS"] ?? 60_000),
        budgetGuard: ledger.guard,
        onUsage: (u) => void ledger.record(runId, u).catch(() => undefined),
      }),
  };
}

// 给模型调用加固定延迟（只用于 Mock 演示）
function delayed(inner: ModelGateway, ms: number): ModelGateway {
  return {
    async call(req) {
      await new Promise((r) => setTimeout(r, ms));
      return inner.call(req);
    },
  };
}
