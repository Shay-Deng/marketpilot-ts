import { loadOntology } from "@marketpilot/operators";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ActivityRulesSource, activityRuleChunks, bjTime, percent } from "../src/chunk/rules.js";
import { schemaDictChunks } from "../src/chunk/schema-dict.js";
import { caseReportChunk } from "../src/chunk/case-report.js";
import { javaMethods, enumCodeChunks, codeSummaryChunk } from "../src/chunk/java.js";
import { HashEmbedder } from "../src/embed.js";
import { KnowledgeIngest, SINCE_EVER } from "../src/ingest.js";
import { OverlapReranker } from "../src/rerank.js";
import { Retriever } from "../src/retriever.js";
import { MemoryKnowledgeStore } from "../src/store.js";

const ontology = loadOntology(readFileSync(new URL("../../operators/src/ontology/chain.yaml", import.meta.url), "utf8"));

export const RULES = ActivityRulesSource.parse({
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
    { awardId: "104", title: "小米台灯", subtitle: null, count: 100, rate: 0.03, tree: "tree_luck_award", highValue: true },
    { awardId: "105", title: "小米su7周体验", subtitle: "抽奖3次后解锁", count: 100, rate: 0.03, tree: "tree_lock_3", highValue: true },
    { awardId: "107", title: "小霸王游戏机", subtitle: "抽奖1次后解锁", count: 100, rate: 0.03, tree: "tree_lock_1", highValue: false },
    { awardId: "108", title: "暴走玩偶", subtitle: null, count: 100, rate: 0.0003, tree: "tree_luck_award", highValue: false },
  ],
  strategyRules: [
    { ruleModel: "rule_blacklist", value: "101", members: 4, desc: "黑名单抽奖，积分兜底" },
    { ruleModel: "rule_weight", value: "10:102,104 70:107,108", desc: "消耗6000分，必中奖范围" },
  ],
  treeNodes: [
    { tree: "tree_luck_award", ruleKey: "rule_stock", value: null, desc: "库存扣减规则" },
    { tree: "tree_luck_award", ruleKey: "rule_luck_award", value: "101:1,100", desc: "兜底奖品随机积分" },
    { tree: "tree_lock_1", ruleKey: "rule_lock", value: "1", desc: "限定用户已完成N次抽奖后解锁" },
    { tree: "tree_lock_3", ruleKey: "rule_lock", value: "3", desc: "限定用户已完成N次抽奖后解锁" },
  ],
  awardNames: { "101": "用户积分", "102": "OpenAI 增加使用次数" },
  configUpdatedAt: "2024-06-22T00:52:19.000Z",
});

describe("活动规则按条款切", () => {
  const chunks = activityRuleChunks(RULES);
  const byKey = Object.fromEntries(chunks.map((c) => [c.anchor.split(":")[2], c]));

  it("条款齐全、按顺序编号、只给 PUBLIC", () => {
    expect(chunks.map((c) => c.anchor.split(":")[2])).toEqual(["time", "entry", "prizes", "lock", "weight", "fallback", "stock", "hold", "blacklist"]);
    expect(chunks.map((c) => c.meta?.["clauseNo"])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(chunks.every((c) => c.visibility === "PUBLIC" && c.activityId === "100301")).toBe(true);
    expect(byKey["prizes"]!.content.startsWith("第3条 奖品与概率")).toBe(true);
  });

  it("奖品表整表一段，列名: 值；概率按百分比", () => {
    const t = byKey["prizes"]!.content;
    expect(t).toContain("奖品: 小米su7周体验 | 中奖概率: 3% | 奖品数量: 100 | 解锁条件: 累计抽奖满 3 次 | 高价值奖品: 是");
    expect(t).toContain("奖品: 暴走玩偶 | 中奖概率: 0.03%");
    expect(percent(0.0001)).toBe("0.01%");
  });

  it("解锁、权重、兜底、黑名单按配置生成；黑名单不列账号", () => {
    expect(byKey["lock"]!.content).toContain("「小霸王游戏机」需要在本活动累计抽奖满 1 次后才能抽中；「小米su7周体验」需要在本活动累计抽奖满 3 次后才能抽中");
    expect(byKey["weight"]!.content).toContain("累计抽奖满 10 次后，每次抽奖只在「OpenAI 增加使用次数」「小米台灯」中抽取");
    expect(byKey["fallback"]!.content).toContain("「随机积分」，随机发放 1～100 积分");
    expect(byKey["blacklist"]!.content).toContain("只能获得「随机积分」");
    expect(byKey["blacklist"]!.content).not.toMatch(/user0|mp_/);
    expect(byKey["time"]!.content).toContain(`北京时间 ${bjTime(RULES.beginAt)}`);
    expect(bjTime(RULES.beginAt)).toBe("2024-03-09 10:15");
  });

  it("没有锁、权重、黑名单、高价值奖品时不生成这些条款", () => {
    const plain = activityRuleChunks({ ...RULES, strategyRules: [], treeNodes: [], awards: RULES.awards.map((a) => ({ ...a, tree: null, highValue: false })), skus: [] });
    expect(plain.map((c) => c.anchor.split(":")[2])).toEqual(["time", "prizes"]);
  });
});

describe("其他知识源的切分", () => {
  it("配置字典一张表一段，表名走精确匹配，标出阶段", () => {
    const [c] = schemaDictChunks({
      tables: [{ table: "user_award_record", sharded: true, database: "big_market_01/02", comment: "用户中奖记录表", columns: [{ name: "award_state", type: "varchar(16)", comment: "奖品状态；create、completed", key: "" }] }],
    });
    expect(c!.exactKeys).toEqual(["user_award_record", "S6"]);
    expect(c!.content).toContain("award_state（varchar(16)）：奖品状态；create、completed");
    expect(c!.visibility).toBe("STAFF");
  });

  it("结案报告一案一段，故障码可精确匹配", () => {
    const c = caseReportChunk({
      runId: "run_1",
      claim: "奖品没到账",
      confirmedBy: "staff",
      report: { verdict: "ROOT_CAUSE_FOUND", rootCause: { stage: "S7", code: "AWARD_TASK_STUCK", summary: "发奖消费者下线" }, evidence: [], confidence: "high", actions: [], unknowns: [] },
    });
    expect(c.exactKeys).toEqual(["AWARD_TASK_STUCK", "S7"]);
    expect(c.content).toContain("根因说明：发奖消费者下线");
  });

  it("Java 按方法切：短方法不收，内部类方法带外层类名，错误码枚举一个码一段", () => {
    const src = `package a.b.strategy.rule.tree;
public class RuleLockLogicTreeNode {
  private int x;
  public int getX() { return x; }
  public String logic(String userId, Long strategyId) {
    long count = 0;
    if (count >= 3) {
      return "ALLOW";
    }
    return "TAKE_OVER";
  }
  static class Inner {
    void run() {
      int a = 1;
      int b = 2;
    }
  }
}`;
    const ms = javaMethods("x/RuleLockLogicTreeNode.java", src);
    expect(ms.map((m) => `${m.className}#${m.methodName}`)).toEqual(["RuleLockLogicTreeNode#logic", "RuleLockLogicTreeNode.Inner#run"]);
    expect(ms[0]!.signature).toBe("public String logic(String userId, Long strategyId)");
    expect(codeSummaryChunk(ms[0]!, "次数锁判断", "abc").exactKeys).toEqual(["RuleLockLogicTreeNode", "logic", "S4"]);
    const enums = enumCodeChunks("ResponseCode.java", `public enum ResponseCode {\n  SUCCESS("0000", "成功"),\n  UN_ERROR("0001", "未知失败"),\n;}`, "abc");
    expect(enums.map((e) => e.anchor)).toEqual(["errcode:ResponseCode.SUCCESS", "errcode:ResponseCode.UN_ERROR"]);
    expect(javaMethods("bad.java", "class {")).toEqual([]);
  });
});

function fixture() {
  let now = new Date("2026-12-01T00:00:00Z");
  const store = new MemoryKnowledgeStore();
  const ingest = new KnowledgeIngest({ store, embedder: new HashEmbedder(), now: () => now });
  const retriever = new Retriever({ store, embedder: new HashEmbedder(), reranker: new OverlapReranker(), now: () => now });
  const fetchJson = async (path: string) => {
    if (path === "/agent/v1/kb/activities") return { activityIds: ["100301"] };
    if (path.startsWith("/agent/v1/kb/activity-rules/")) return RULES;
    throw new Error(path);
  };
  return { store, ingest, retriever, fetchJson, setNow: (d: Date) => (now = d) };
}

describe("入库与版本", () => {
  it("内容没变不出新版本；改了规则出新版本，旧版本保留、按事件时间选", async () => {
    const { ingest, retriever, fetchJson, setNow } = fixture();
    const first = await ingest.activityRules(fetchJson, "100301");
    expect(first.changed).toBe(true);
    expect((await ingest.activityRules(fetchJson, "100301")).changed).toBe(false);

    // 改概率：新版本从 configUpdatedAt 生效
    setNow(new Date("2026-12-05T00:00:00Z"));
    const changed = { ...RULES, awards: RULES.awards.map((a) => (a.awardId === "105" ? { ...a, rate: 0.01 } : a)), configUpdatedAt: "2026-12-04T00:00:00.000Z" };
    const second = await ingest.activityRules(async () => changed, "100301");
    expect(second.changed).toBe(true);
    expect(second.version).not.toBe(first.version);

    const q = { query: "小米su7周体验的中奖概率是多少", activityId: "100301" };
    const now = await retriever.search(q, "PUBLIC");
    expect(now.hits[0]!.anchor).toBe("rule:100301:prizes");
    expect(now.hits[0]!.content).toContain("小米su7周体验 | 中奖概率: 1%");
    const before = await retriever.search({ ...q, at: "2026-12-01T00:00:00.000Z" }, "PUBLIC");
    expect(before.hits[0]!.content).toContain("小米su7周体验 | 中奖概率: 3%");
    expect(before.hits[0]!.version).toBe(first.version);
  });

  it("底座里没有的活动，规则失效", async () => {
    const { ingest, store, fetchJson } = fixture();
    await ingest.allActivityRules(fetchJson);
    const s = await ingest.allActivityRules(async (p) => (p === "/agent/v1/kb/activities" ? { activityIds: [] } : fetchJson(p)));
    expect(s.retired).toBe(1);
    expect(await store.currentVersion("rules:100301")).toBeNull();
  });

  it("代码摘要按方法原文缓存：第二次不再调模型", async () => {
    const { ingest } = fixture();
    const cache = new Map<string, string>();
    const c = { get: async (k: string) => cache.get(k) ?? null, put: async (k: string, v: string) => void cache.set(k, v) };
    let calls = 0;
    const summarize = async (ms: { methodName: string }[]) => {
      calls++;
      return ms.map((m) => `${m.methodName} 的摘要`);
    };
    const src = "package a.b.award;\nclass AwardService {\n  void distribute() {\n    int a = 1;\n    int b = 2;\n  }\n}";
    const r1 = await ingest.javaCode([["AwardService.java", src]], "v1", summarize, c, "m");
    expect(r1.summarized).toBe(1);
    const r2 = await ingest.javaCode([["AwardService.java", src]], "v1", summarize, c, "m");
    expect(r2.summarized).toBe(0);
    expect(calls).toBe(1);
    const r3 = await ingest.javaCode([], "v1", summarize, c, "m");
    expect(r3.retired).toBe(1);
  });
});

describe("检索", () => {
  async function loaded() {
    const f = fixture();
    await f.ingest.activityRules(f.fetchJson, "100301");
    await f.ingest.ontologyCodes(ontology, (code) => (code === "AWARD_TASK_STUCK" ? ["补发奖品"] : []));
    await f.ingest.confirmedCase(
      {
        runId: "run_9",
        claim: "奖品一直没到账",
        confirmedBy: "staff",
        report: { verdict: "ROOT_CAUSE_FOUND", rootCause: { stage: "S7", code: "AWARD_TASK_STUCK", summary: "发奖消费者下线，任务卡在 create" }, evidence: [], confidence: "high", actions: [], unknowns: [] },
      },
      new Date("2026-11-30T00:00:00Z"),
    );
    return f;
  }

  it("故障码走精确匹配排第一；员工范围能查到故障码和结案报告", async () => {
    const { retriever } = await loaded();
    const r = await retriever.search({ query: "AWARD_TASK_STUCK 是什么意思，怎么处理" }, "STAFF");
    const code = r.hits.find((h) => h.anchor === "code:AWARD_TASK_STUCK")!;
    expect(r.hits.indexOf(code)).toBeLessThan(2);
    expect(code.ranks.exact).not.toBeNull();
    expect(r.hits.map((h) => h.anchor)).toContain("case:run_9");
    expect(r.entities).toContain("AWARD_TASK_STUCK");
  });

  it("PUBLIC 范围只返回活动规则", async () => {
    const { retriever } = await loaded();
    const r = await retriever.search({ query: "AWARD_TASK_STUCK 奖品没到账" }, "PUBLIC");
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits.every((h) => h.source === "ACTIVITY_RULE")).toBe(true);
  });

  it("口语问题：大奖抽不到 → 解锁条款", async () => {
    const { retriever } = await loaded();
    const r = await retriever.search({ query: "为什么大奖一直抽不到", activityId: "100301", sources: ["ACTIVITY_RULE"] }, "PUBLIC");
    expect(r.hits.slice(0, 3).map((h) => h.anchor)).toContain("rule:100301:lock");
  });

  it("向量失败降级为关键词，精排失败按 RRF 顺序", async () => {
    const f = await loaded();
    const broken = new Retriever({
      store: f.store,
      embedder: { model: "hash/1024", embed: async () => Promise.reject(new Error("down")) },
      reranker: { model: "x", score: async () => Promise.reject(new Error("down")) },
    });
    const r = await broken.search({ query: "兜底奖品是什么", activityId: "100301" }, "PUBLIC");
    expect(r.degraded).toEqual(["VECTOR", "RERANK"]);
    expect(r.hits[0]!.ranks.vector).toBeNull();
    expect(r.hits.map((h) => h.anchor)).toContain("rule:100301:fallback");
  });

  it("其他活动的规则被过滤；事件时间早于活动开始时查不到这场活动的规则", async () => {
    const { retriever } = await loaded();
    const other = await retriever.search({ query: "兜底奖品", activityId: "999999", sources: ["ACTIVITY_RULE"] }, "PUBLIC");
    expect(other.hits).toEqual([]);
    const early = await retriever.search({ query: "兜底奖品", activityId: "100301", at: "2020-01-01T00:00:00.000Z" }, "PUBLIC");
    expect(early.hits).toEqual([]);
    expect(SINCE_EVER.getUTCFullYear()).toBe(2000);
  });
});

describe("公开口径：代码段落去掉课程品牌", () => {
  it("包路径、作者署名不进知识库", async () => {
    const { scrub, shortPath } = await import("../src/chunk/java.js");
    expect(shortPath("big-market-domain/src/main/java/cn/bugstack/domain/award/AwardService.java")).toBe("big-market-domain/domain/award/AwardService.java");
    expect(scrub("import cn.bugstack.types.Constants; // @author 小傅哥 bugstack.cn")).not.toMatch(/bugstack|小傅哥/);
  });
});
