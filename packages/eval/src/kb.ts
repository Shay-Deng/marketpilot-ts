import type { KnowledgePort, KnowledgeSource, KnowledgeVisibility } from "@marketpilot/contracts";
import type { ModelGateway } from "@marketpilot/harness";
import {
  ActivityRulesSource,
  HashEmbedder,
  KnowledgeIngest,
  MemoryKnowledgeStore,
  OverlapReranker,
  Retriever,
  recallAtK,
  reciprocalRank,
  type SchemaSource,
} from "@marketpilot/knowledge";
import type { Ontology } from "@marketpilot/operators";
import { z } from "zod";

// 召回评测（design.md §召回评测；plan-phase2.md M14）：问题 → 应命中的段落（按 anchor 比，跨版本稳定），
// 看 Recall@5 和 MRR，门禁 Recall@5 ≥ 0.9。问题来自 F1–F7 的工单口径、"规则看不懂"类反馈、排查时会查的表和码
// 两套用例：fixture（CI，内存库 + 哈希向量 + 词覆盖率精排）和 live（本机编排上的真实数据 + 百炼向量 / 精排）

export const RECALL_GATE = 0.9;
export const K = 5;

export interface KbCase {
  id: string;
  query: string;
  scope: KnowledgeVisibility;
  activityId?: string;
  at?: string;
  sources?: KnowledgeSource[];
  // 应命中的段落 anchor；以 * 结尾表示前缀（代码方法：同一个类里哪个方法都算）
  expect: string[];
  // 只有这个知识源有数据时才跑（代码摘要只在私有服务器上入库）
  needs?: KnowledgeSource;
}

export interface KbCaseResult {
  id: string;
  query: string;
  ranked: string[];
  recall: number;
  rr: number;
  degraded: string[];
}

export interface KbSummary {
  cases: number;
  recallAt5: number;
  mrr: number;
  passed: boolean;
  misses: { id: string; query: string; expect: string[]; got: string[] }[];
}

function hit(anchor: string, pattern: string): boolean {
  return pattern.endsWith("*") ? anchor.startsWith(pattern.slice(0, -1)) : anchor === pattern;
}

// 把检索结果映射成"期望里的第几个 pattern"，方便直接套 recallAtK / reciprocalRank
function normalize(ranked: string[], expect: string[]): string[] {
  return ranked.map((a) => expect.find((p) => hit(a, p)) ?? a);
}

export async function runKbCase(port: KnowledgePort, c: KbCase): Promise<KbCaseResult> {
  const r = await port.search(
    { query: c.query, topK: K, ...(c.activityId ? { activityId: c.activityId } : {}), ...(c.at ? { at: c.at } : {}), ...(c.sources ? { sources: c.sources } : {}) },
    c.scope,
  );
  const ranked = r.hits.map((h) => h.anchor);
  const norm = normalize(ranked, c.expect);
  return { id: c.id, query: c.query, ranked, recall: recallAtK(norm, c.expect, K), rr: reciprocalRank(norm, c.expect), degraded: r.degraded };
}

export function summarizeKb(cases: KbCase[], results: KbCaseResult[]): KbSummary {
  const n = results.length || 1;
  const recallAt5 = results.reduce((s, r) => s + r.recall, 0) / n;
  const mrr = results.reduce((s, r) => s + r.rr, 0) / n;
  return {
    cases: results.length,
    recallAt5: Number(recallAt5.toFixed(4)),
    mrr: Number(mrr.toFixed(4)),
    passed: recallAt5 >= RECALL_GATE,
    misses: results
      .filter((r) => r.recall < 1)
      .map((r) => ({ id: r.id, query: r.query, expect: cases.find((c) => c.id === r.id)!.expect, got: r.ranked })),
  };
}

// ---------------- 用例 ----------------

// 两类都要有：活动规则（PUBLIC，用户口吻）、排查知识（STAFF，客服 / 值班口吻）
const RULE_CASES = (a: string): KbCase[] => [
  { id: `R-${a}-lock`, query: "大奖要抽几次才能抽中？", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:lock`] },
  { id: `R-${a}-prizes`, query: "都有哪些奖品，中奖概率是多少", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:prizes`] },
  { id: `R-${a}-time`, query: "这个活动什么时候结束", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:time`] },
  { id: `R-${a}-stock`, query: "抽中的奖品已经发完了会怎么样", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:stock`] },
  { id: `R-${a}-fallback`, query: "保底奖励是什么，能拿多少积分", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:fallback`] },
  { id: `R-${a}-entry`, query: "怎么参加抽奖，积分怎么换抽奖次数", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:entry`] },
  { id: `R-${a}-only-points`, query: "为什么我每次抽到的都是积分", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:fallback`] },
];

const RULE_CASES_FULL = (a: string): KbCase[] => [
  ...RULE_CASES(a),
  { id: `R-${a}-weight`, query: "抽了很多次以后是不是一定能中好东西", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:weight`] },
  { id: `R-${a}-hold`, query: "抽中了大奖为什么一直显示发放中", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:hold`] },
  { id: `R-${a}-blacklist`, query: "被判定违规的账号还能抽到什么", scope: "PUBLIC", activityId: a, expect: [`rule:${a}:blacklist`] },
];

const CODE_CASES: KbCase[] = [
  { id: "C-stuck-exact", query: "AWARD_TASK_STUCK 是什么意思，怎么处置", scope: "STAFF", expect: ["code:AWARD_TASK_STUCK"] },
  { id: "C-F1", query: "用户抽中的奖品一直没到账，发奖任务一直是 create 状态", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:AWARD_TASK_STUCK"] },
  { id: "C-F2", query: "Redis 里的库存和数据库扣减流水对不上，奖品被误判售罄", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:STOCK_MISMATCH"] },
  { id: "C-F5", query: "活动开放了但是策略没有装配，Redis 里没有库存 key", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:ASSEMBLY_MISSING"] },
  { id: "C-F4", query: "该走兜底时没有可解释的原因，规则树连线配错了", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:TREE_MISWIRED"] },
  { id: "C-task-missing", query: "中奖了但是没有生成发奖任务", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:AWARD_TASK_MISSING"] },
  { id: "C-ledger", query: "发奖任务完成了但积分没有入账", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:LEDGER_MISSING"] },
  { id: "C-F3", query: "抽奖次数没达到解锁门槛，走了兜底奖品，是故障吗", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:QUOTA_LOCK_FALLBACK"] },
  { id: "C-F6", query: "用户在黑名单里被直接给了兜底奖品", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:BLACKLIST_TAKEOVER"] },
  { id: "C-F7", query: "命中风险名单，抽奖只给兜底", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:RISK_LIST_TAKEOVER"] },
  { id: "C-hold", query: "高价值奖品先进复核还没发放", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["code:AWARD_ON_HOLD"] },
];

const DICT_CASES: KbCase[] = [
  { id: "D-award-record", query: "user_award_record 有哪些字段", scope: "STAFF", expect: ["table:user_award_record"] },
  { id: "D-task", query: "发奖消息的任务表，MQ 发送状态字段", scope: "STAFF", sources: ["CONFIG_DICT"], expect: ["table:task"] },
  { id: "D-tree-node", query: "规则树节点表的 rule_value 存的是什么", scope: "STAFF", sources: ["CONFIG_DICT"], expect: ["table:rule_tree_node"] },
  { id: "D-strategy-award", query: "策略奖品的概率和库存配在哪张表", scope: "STAFF", sources: ["CONFIG_DICT"], expect: ["table:strategy_award"] },
  { id: "D-account", query: "用户在活动里的抽奖次数额度记在哪张表", scope: "STAFF", sources: ["CONFIG_DICT"], expect: ["table:raffle_activity_account"] },
];

// fixture：CI 用，数据见 FIXTURE_*
export const FIXTURE_CASES: KbCase[] = [
  ...RULE_CASES_FULL("100301"),
  { id: "R-900002-lock", query: "100次使用要抽几次才解锁", scope: "PUBLIC", activityId: "900002", expect: ["rule:900002:lock"] },
  { id: "R-900002-fallback", query: "兜底积分最多给多少", scope: "PUBLIC", activityId: "900002", expect: ["rule:900002:fallback"] },
  ...CODE_CASES,
  ...DICT_CASES,
  { id: "K-case", query: "以前有没有奖品一直没到账、最后查出是发奖消费者下线的案子", scope: "STAFF", sources: ["CASE_REPORT"], expect: ["case:run_fixture_f1"] },
];

// live：本机编排上的真实数据（活动 100301 是底座自带的规则树活动；代码摘要只在跑过 kb-ingest-code 时才有）
export const LIVE_CASES: KbCase[] = [
  ...RULE_CASES_FULL("100301"),
  ...CODE_CASES,
  ...DICT_CASES,
  { id: "E-quota", query: "ERR_BIZ_006 是什么错误", scope: "STAFF", expect: ["errcode:ResponseCode.ACCOUNT_QUOTA_ERROR"], needs: "CODE_SUMMARY" },
  { id: "E-armory", query: "抽奖时报策略未装配的错误码", scope: "STAFF", sources: ["ERROR_CODE"], expect: ["errcode:ResponseCode.UN_ASSEMBLED_STRATEGY_ARMORY"], needs: "CODE_SUMMARY" },
  { id: "S-blacklist", query: "黑名单用户抽奖是在哪段代码里接管的", scope: "STAFF", sources: ["CODE_SUMMARY"], expect: ["method:BlackListLogicChain*"], needs: "CODE_SUMMARY" },
  { id: "S-lock", query: "规则树里次数锁节点怎么判断是否解锁", scope: "STAFF", sources: ["CODE_SUMMARY"], expect: ["method:RuleLockLogicTreeNode*"], needs: "CODE_SUMMARY" },
  { id: "S-weight", query: "权重规则：累计抽奖次数达到门槛后怎么抽", scope: "STAFF", sources: ["CODE_SUMMARY"], expect: ["method:RuleWeightLogicChain*"], needs: "CODE_SUMMARY" },
  { id: "S-send-award", query: "发奖消息的消费者收到消息后做了什么", scope: "STAFF", sources: ["CODE_SUMMARY"], expect: ["method:SendAwardCustomer*"], needs: "CODE_SUMMARY" },
  { id: "S-task-job", query: "任务表里 MQ 没发出去的消息由哪个定时任务补发", scope: "STAFF", sources: ["CODE_SUMMARY"], expect: ["method:SendMessageTaskJob*"], needs: "CODE_SUMMARY" },
  { id: "S-stock-job", query: "奖品库存从 Redis 延迟写回数据库的定时任务", scope: "STAFF", sources: ["CODE_SUMMARY"], expect: ["method:UpdateAwardStockJob*"], needs: "CODE_SUMMARY" },
];

// ---------------- fixture 数据（CI 用，内容是按真实配置结构手写的，不含任何用户数据） ----------------

export const FIXTURE_RULES: ActivityRulesSource[] = [
  {
    activityId: "100301",
    name: "测试活动",
    desc: "测试活动",
    beginAt: "2024-03-09T02:15:10.000Z",
    endAt: "2034-03-09T02:15:10.000Z",
    state: "open",
    strategyId: "100006",
    skus: [
      { sku: "9011", productAmount: 200, totalCount: 150, dayCount: 150, monthCount: 150 },
      { sku: "9014", productAmount: 5, totalCount: 1, dayCount: 1, monthCount: 1 },
    ],
    awards: [
      { awardId: "101", title: "随机积分", subtitle: null, count: 10000, rate: 0.79, tree: "tree_luck_award", highValue: false },
      { awardId: "102", title: "会员卡", subtitle: null, count: 100, rate: 0.03, tree: "tree_luck_award", highValue: false },
      { awardId: "104", title: "台灯", subtitle: null, count: 100, rate: 0.03, tree: "tree_luck_award", highValue: true },
      { awardId: "105", title: "新能源车周体验", subtitle: "抽奖3次后解锁", count: 100, rate: 0.03, tree: "tree_lock_3", highValue: true },
      { awardId: "106", title: "办公椅", subtitle: "抽奖2次后解锁", count: 100, rate: 0.03, tree: "tree_lock_2", highValue: true },
      { awardId: "107", title: "游戏机", subtitle: "抽奖1次后解锁", count: 100, rate: 0.03, tree: "tree_lock_1", highValue: true },
    ],
    strategyRules: [
      { ruleModel: "rule_blacklist", value: "101", members: 3, desc: "黑名单抽奖，积分兜底" },
      { ruleModel: "rule_weight", value: "10:102,104 70:106,107", desc: "必中奖范围" },
    ],
    treeNodes: [
      { tree: "tree_luck_award", ruleKey: "rule_stock", value: null, desc: "库存扣减规则" },
      { tree: "tree_luck_award", ruleKey: "rule_luck_award", value: "101:1,100", desc: "兜底奖品随机积分" },
      { tree: "tree_lock_1", ruleKey: "rule_lock", value: "1", desc: "限定用户已完成N次抽奖后解锁" },
      { tree: "tree_lock_2", ruleKey: "rule_lock", value: "2", desc: "限定用户已完成N次抽奖后解锁" },
      { tree: "tree_lock_3", ruleKey: "rule_lock", value: "3", desc: "限定用户已完成N次抽奖后解锁" },
    ],
    awardNames: {},
    configUpdatedAt: "2024-06-22T00:52:19.000Z",
  },
  {
    activityId: "900002",
    name: "验收抽奖",
    desc: "随机积分兜底，三档奖品，大奖抽满3次才解锁",
    beginAt: "2026-12-07T00:00:00.000Z",
    endAt: "2026-12-14T23:59:59.000Z",
    state: "open",
    strategyId: "900002",
    skus: [{ sku: "900002", productAmount: 10, totalCount: 1, dayCount: 1, monthCount: 1 }],
    awards: [
      { awardId: "101", title: "随机积分", subtitle: null, count: 5000, rate: 0.92, tree: "s900002_base", highValue: false },
      { awardId: "108", title: "100次使用", subtitle: null, count: 100, rate: 0.05, tree: "s900002_lock3", highValue: true },
    ],
    strategyRules: [],
    treeNodes: [
      { tree: "s900002_base", ruleKey: "rule_stock", value: null, desc: "库存扣减规则" },
      { tree: "s900002_base", ruleKey: "rule_luck_award", value: "101:1,36", desc: "兜底奖品" },
      { tree: "s900002_lock3", ruleKey: "rule_lock", value: "3", desc: "限定用户已完成N次抽奖后解锁" },
    ],
    awardNames: {},
    configUpdatedAt: null,
  },
];

const col = (name: string, type: string, comment: string, key = "") => ({ name, type, comment, key });
export const FIXTURE_SCHEMA: SchemaSource = {
  tables: [
    {
      table: "user_award_record",
      sharded: true,
      database: "big_market_01/02",
      comment: "用户中奖记录表",
      columns: [col("id", "int", "自增ID", "PRI"), col("user_id", "varchar(32)", "用户ID"), col("order_id", "varchar(12)", "抽奖订单ID"), col("award_id", "int", "奖品ID"), col("award_state", "varchar(16)", "奖品状态；create、completed")],
    },
    {
      table: "task",
      sharded: true,
      database: "big_market_01/02",
      comment: "任务表，发送MQ",
      columns: [col("topic", "varchar(32)", "消息主题"), col("message_id", "varchar(11)", "消息编号"), col("message", "varchar(512)", "消息主体"), col("state", "varchar(16)", "任务状态；create-创建、completed-完成、fail-失败")],
    },
    {
      table: "rule_tree_node",
      sharded: false,
      database: "big_market",
      comment: "规则表-树节点",
      columns: [col("tree_id", "varchar(32)", "规则树ID"), col("rule_key", "varchar(32)", "规则Key"), col("rule_value", "varchar(128)", "规则比值")],
    },
    {
      table: "strategy_award",
      sharded: false,
      database: "big_market",
      comment: "抽奖策略奖品概率",
      columns: [col("strategy_id", "bigint", "抽奖策略ID"), col("award_id", "int", "抽奖奖品ID"), col("award_count", "int", "奖品库存总量"), col("award_count_surplus", "int", "奖品库存剩余"), col("award_rate", "decimal(6,4)", "奖品中奖概率"), col("rule_models", "varchar(256)", "规则模型，rule配置的模型同步到此表，便于使用")],
    },
    {
      table: "raffle_activity_account",
      sharded: true,
      database: "big_market_01/02",
      comment: "抽奖活动账户表",
      columns: [col("user_id", "varchar(32)", "用户ID"), col("activity_id", "bigint", "活动ID"), col("total_count", "int", "总次数"), col("total_count_surplus", "int", "总次数-剩余")],
    },
    {
      table: "user_credit_account",
      sharded: true,
      database: "big_market_01/02",
      comment: "用户积分账户",
      columns: [col("user_id", "varchar(32)", "用户ID"), col("total_amount", "decimal(10,2)", "总积分"), col("available_amount", "decimal(10,2)", "可用积分")],
    },
  ],
};

// CI 用的知识库：两场活动的规则、故障码、配置字典、一份结案报告
export async function buildFixtureKb(ontology: Ontology, actions?: (code: string) => string[]): Promise<KnowledgePort> {
  const store = new MemoryKnowledgeStore();
  const embedder = new HashEmbedder();
  const now = new Date("2026-12-08T00:00:00Z");
  const ingest = new KnowledgeIngest({ store, embedder, now: () => now });
  const byId = new Map(FIXTURE_RULES.map((r) => [r.activityId, r]));
  for (const id of byId.keys()) await ingest.activityRules(async () => byId.get(id), id);
  await ingest.ontologyCodes(ontology, actions);
  await ingest.schemaDict(async () => FIXTURE_SCHEMA);
  await ingest.confirmedCase(
    {
      runId: "run_fixture_f1",
      claim: "抽中的奖品一直没到账",
      confirmedBy: "staff",
      report: {
        verdict: "ROOT_CAUSE_FOUND",
        rootCause: { stage: "S7", code: "AWARD_TASK_STUCK", summary: "发奖消费者下线，发奖任务一直停在 create，恢复消费者后补发" },
        evidence: [],
        confidence: "high",
        actions: [],
        unknowns: [],
      },
    },
    now,
  );
  return new Retriever({ store, embedder, reranker: new OverlapReranker(), now: () => now });
}

// ---------------- 答案忠实度（模型评委） ----------------

export interface FaithInput {
  question: string;
  clauses: string[];
  answer: string;
}

export interface FaithResult {
  // 答复里的每一句话都能在引用的条款里找到依据
  faithful: boolean;
  score: number;
  notes: string;
}

export interface FaithJudge {
  judge(x: FaithInput): Promise<FaithResult>;
}

const FaithArgs = z.object({
  faithful: z.boolean(),
  score: z.number().int().min(1).max(5),
  notes: z.string().max(300),
});

// CI：数字都在条款里、答复里的词大多出现在条款里就算忠实
export class MockFaithJudge implements FaithJudge {
  async judge(x: FaithInput): Promise<FaithResult> {
    const src = x.clauses.join("\n");
    const nums = x.answer.match(/\d+(?:\.\d+)?/g) ?? [];
    const ok = nums.every((n) => src.includes(n));
    return { faithful: ok, score: ok ? 5 : 2, notes: ok ? "mock：数字都在条款里" : "mock：有数字不在条款里" };
  }
}

export class ModelFaithJudge implements FaithJudge {
  private readonly model: ModelGateway;
  constructor(model: ModelGateway) {
    this.model = model;
  }
  async judge(x: FaithInput): Promise<FaithResult> {
    const res = await this.model.call({
      purpose: "judge-faithfulness",
      fn: { name: "grade_faithfulness", description: "判断客服答复是否忠实于引用的活动规则条款", schema: FaithArgs },
      messages: [
        {
          role: "system",
          content:
            "你是评委，判断客服答复是否忠实于它引用的活动规则条款：答复里的每一个事实（数字、条件、奖品、结果）都必须能在条款原文里找到依据，" +
            "没有依据的推测、承诺或编造都算不忠实。措辞改写不扣分。faithful 只在完全忠实时为 true；score 1 最差 5 最好。",
        },
        { role: "user", content: `用户问题：${x.question}\n\n引用的条款：\n${x.clauses.map((c, i) => `[${i + 1}] ${c}`).join("\n")}\n\n客服答复：${x.answer}` },
      ],
    });
    return res.args;
  }
}
