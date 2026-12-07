import type { KnowledgeHit, KnowledgePort, KnowledgeVisibility, SearchKnowledgeInput } from "@marketpilot/contracts";
import { createKnowledgeTool, InMemoryEvidenceStore, InMemoryResultStore, type ModelGateway, ToolRegistry } from "@marketpilot/harness";
import { describe, expect, it } from "vitest";
import { FaqMockModel, runFaq, validateAnswer } from "../src/index.js";

const hit = (key: string, content: string, source: KnowledgeHit["source"] = "ACTIVITY_RULE"): KnowledgeHit => ({
  chunkId: `kb_${key.padEnd(12, "0")}`,
  source,
  anchor: `rule:100301:${key}`,
  title: `活动 100301 规则 ${key}`,
  content,
  version: "v1",
  validFrom: "2024-03-09T02:15:10.000Z",
  ranks: { exact: null, keyword: 1, vector: 1 },
  score: 0.9,
});

const LOCK = hit("a10c", "第4条 奖品解锁：「小米su7周体验」需要在本活动累计抽奖满 3 次后才能抽中。抽奖次数还没达到解锁门槛时会改发兜底奖品。");
const FALLBACK = hit("fa11", "第6条 兜底奖品：兜底奖品是「随机积分」，随机发放 1～100 积分。");

class FakePort implements KnowledgePort {
  calls: { input: SearchKnowledgeInput; scope: KnowledgeVisibility }[] = [];
  private readonly hits: KnowledgeHit[];
  constructor(hits: KnowledgeHit[]) {
    this.hits = hits;
  }
  async search(input: SearchKnowledgeInput, scope: KnowledgeVisibility) {
    this.calls.push({ input, scope });
    return { dataAsOf: "2026-12-06T00:00:00.000Z", rewritten: input.query, entities: [], hits: this.hits, degraded: [] };
  }
}

function deps(port: KnowledgePort, model: ModelGateway) {
  const registry = new ToolRegistry().register(createKnowledgeTool(port, "PUBLIC"));
  return { registry, model, evidence: new InMemoryEvidenceStore(), results: new InMemoryResultStore() };
}

const INPUT = { runId: "run_faq", question: "大奖要抽几次才能中？", activityId: "100301", at: "2026-12-05T00:00:00.000Z" };

describe("validateAnswer：引用和数字", () => {
  it("引用检索到的条款、数字都在原文里 → 通过", () => {
    expect(validateAnswer("小米su7周体验需要累计抽奖满 3 次后才能抽中。", [LOCK.chunkId], [LOCK])).toEqual([]);
  });

  it("没引用、引用不存在的条款、数字对不上、带链接都拦下", () => {
    expect(validateAnswer("抽满 3 次解锁。", [], [LOCK])).toContain("没有引用任何条款");
    expect(validateAnswer("抽满 3 次解锁。", ["kb_ffffffffffff"], [LOCK]).join()).toContain("检索结果里没有的条款");
    expect(validateAnswer("抽满 5 次解锁。", [LOCK.chunkId], [LOCK]).join()).toContain("数字 5");
    expect(validateAnswer("详见 https://x.com 第4条", [LOCK.chunkId], [LOCK]).join()).toContain("链接");
  });

  it("数字只能来自被引用的条款，别的检索结果里有也不算", () => {
    expect(validateAnswer("随机发放 1～100 积分。", [LOCK.chunkId], [LOCK, FALLBACK]).join()).toContain("数字 1、100");
  });
});

describe("runFaq", () => {
  it("检索走 PUBLIC 范围、只查活动规则、带事件时间；模型答复过校验", async () => {
    const port = new FakePort([LOCK, FALLBACK]);
    const events: string[] = [];
    const r = await runFaq({ ...deps(port, new FaqMockModel()), emit: (e) => void events.push(e.type) }, INPUT);
    expect(port.calls[0]!.scope).toBe("PUBLIC");
    expect(port.calls[0]!.input).toMatchObject({ activityId: "100301", sources: ["ACTIVITY_RULE"], at: INPUT.at });
    expect(r.mode).toBe("MODEL");
    expect(r.citations.map((c) => c.anchor)).toEqual(["rule:100301:a10c"]);
    expect(r.answer).toContain("3 次");
    expect(events).toEqual(["step.started", "tool.called", "tool.result", "step.started"]);
  });

  it("模型编造（数字、引用对不上）→ 用排第一的条款原文", async () => {
    const r = await runFaq(deps(new FakePort([LOCK]), new FaqMockModel("fabricate")), INPUT);
    expect(r.mode).toBe("FALLBACK");
    expect(r.answer).toBe(`根据活动规则${LOCK.content}`);
    expect(r.issues.join()).toContain("检索结果里没有的条款");
  });

  it("模型调用失败也用条款原文", async () => {
    const failing: ModelGateway = { call: async () => Promise.reject(new Error("down")) };
    const r = await runFaq(deps(new FakePort([LOCK]), failing), INPUT);
    expect(r.mode).toBe("FALLBACK");
    expect(r.issues[0]).toContain("模型调用失败");
  });

  it("没检索到条款 → 转人工；非活动规则的段落不会被用来答复", async () => {
    const r = await runFaq(deps(new FakePort([hit("x", "故障码 AWARD_TASK_STUCK", "ERROR_CODE")]), new FaqMockModel()), INPUT);
    expect(r.mode).toBe("NO_MATCH");
    expect(r.answer).toBe("");
  });
});
