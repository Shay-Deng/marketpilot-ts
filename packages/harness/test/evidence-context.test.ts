import type { RcaReport } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import {
  extractNumbers,
  InMemoryEvidenceStore,
  InMemoryResultStore,
  makeEvidence,
  offloadIfLarge,
  redact,
  renderContext,
  validateCitations,
  verifyCompaction,
} from "../src/index.js";

const now = new Date("2026-11-20T10:40:00.000Z");

describe("证据库", () => {
  it("同一内容生成同一个 evidenceId，重复写入只保留一条", async () => {
    const store = new InMemoryEvidenceStore();
    const draft = { level: 2 as const, stage: "S7" as const, summary: "任务卡住", payload: { taskId: "t1", ageMin: 40 } };
    const a = makeEvidence("r1", "op", draft, now);
    const b = makeEvidence("r1", "op", { ...draft, payload: { ageMin: 40, taskId: "t1" } }, now);
    expect(a.evidenceId).toBe(b.evidenceId);
    expect(a.evidenceId).toMatch(/^ev_[0-9a-f]{16}$/);
    await store.put(a);
    await store.put(b);
    expect(await store.list("r1")).toHaveLength(1);
    expect(await store.get("r1", a.evidenceId)).toEqual(a);
    expect(await store.list("other")).toEqual([]);
  });
  it("不同 run 的同一内容是不同证据", () => {
    const d = { level: 1 as const, stage: null, summary: "x", payload: 1 };
    expect(makeEvidence("r1", "s", d, now).evidenceId).not.toBe(makeEvidence("r2", "s", d, now).evidenceId);
  });
});

describe("数字抽取（plan.md §3 #12）", () => {
  it("排除阶段号、证据等级和 id，归一化千分位", () => {
    expect(extractNumbers("S7 阶段的任务 t1 卡了 40 分钟，L4 证据 ev_abc123，影响 1,234 人，占 18.5%")).toEqual([40, 1234, 18.5]);
  });
});

describe("引用校验", () => {
  const e1 = makeEvidence("r1", "op", { level: 4, stage: "S7", summary: "消费者 09:58 下线", payload: { at: "09:58", offlineMin: 42 } }, now);
  const e2 = makeEvidence("r1", "op", { level: 2, stage: "S7", summary: "任务卡了约 40 分钟", payload: { ageMin: 40 } }, now);
  const report = (over: Partial<RcaReport> = {}): RcaReport => ({
    verdict: "ROOT_CAUSE_FOUND",
    rootCause: { stage: "S7", code: "AWARD_TASK_STUCK", summary: "发奖消费者下线 42 分钟，任务卡了 40 分钟" },
    evidence: [
      { evidenceId: e1.evidenceId, level: 4, summary: "消费者下线" },
      { evidenceId: e2.evidenceId, level: 2, summary: "任务卡了 40 分钟" },
    ],
    confidence: "high",
    actions: [],
    unknowns: [],
    ...over,
  });

  it("引用都存在、数字都对得上 → 没有问题", () => {
    expect(validateCitations(report(), [e1, e2])).toEqual([]);
  });
  it("引用不存在的 evidenceId", () => {
    const r = report({ evidence: [{ evidenceId: "ev_doesnotexist", level: 4, summary: "x" }] });
    expect(validateCitations(r, [e1, e2]).map((i) => i.type)).toContain("MISSING_EVIDENCE");
  });
  it("模型改了证据等级", () => {
    const r = report({ evidence: [{ evidenceId: e2.evidenceId, level: 4, summary: "任务卡了 40 分钟" }] });
    expect(validateCitations(r, [e1, e2]).map((i) => i.type)).toContain("LEVEL_MISMATCH");
  });
  it("根因摘要里编了一个证据里没有的数字", () => {
    const r = report({ rootCause: { stage: "S7", code: "X", summary: "影响了 3000 个用户" } });
    expect(validateCitations(r, [e1, e2])).toEqual([expect.objectContaining({ type: "NUMBER_MISMATCH" })]);
  });
  it("证据摘要里的数字和原文不一致", () => {
    const r = report({ evidence: [{ evidenceId: e2.evidenceId, level: 2, summary: "任务卡了 50 分钟" }] });
    expect(validateCitations(r, [e1, e2]).map((i) => i.type)).toContain("NUMBER_MISMATCH");
  });
});

describe("大结果卸载", () => {
  it("小结果原样返回，大结果落库只给开头和 resultRef，可以分段读回", async () => {
    const store = new InMemoryResultStore();
    expect(await offloadIfLarge(store, "r1", { a: 1 }, 100)).toEqual({ preview: { a: 1 }, truncated: false });
    const big = { rows: Array.from({ length: 200 }, (_, i) => ({ i })) };
    const r = await offloadIfLarge(store, "r1", big, 100);
    expect(r.truncated).toBe(true);
    const page = await store.read(r.resultRef!, 0, 20);
    expect(page!.total).toBe(JSON.stringify(big).length);
    expect(page!.chunk).toBe(JSON.stringify(big).slice(0, 20));
    expect(await store.read("nope", 0, 1)).toBeUndefined();
  });
});

describe("脱敏", () => {
  it("手机号和身份证号打码，嵌套结构也处理", () => {
    expect(redact({ phone: "13812345678", list: ["身份证 110101199001011234"], n: 5 })).toEqual({
      phone: "138****5678",
      list: ["身份证 110101********1234"],
      n: 5,
    });
  });
});

describe("分层上下文与压缩校验", () => {
  const layers = {
    L0: "你是抽奖链路排查助手",
    L1: ["不能修改生产配置", "结论必须引用 evidenceId"],
    L2: "用户 u_target 说抽中了没到账",
    L3: [{ evidenceId: "ev_0001aaaa", summary: "任务卡了 40 分钟" }],
    L4: Array.from({ length: 6 }, (_, i) => ({ id: `call${i}`, text: `证据 ev_call000${i} 返回 ${i * 7} 条记录 `.repeat(20) })),
  };

  it("预算充足时不压缩", () => {
    const r = renderContext(layers, 100_000);
    expect(r.compactedL4).toBe(0);
    expect(r.text).toContain("不能修改生产配置");
  });

  it("超过水位线时先压缩最老的工具结果，约束原文不动，校验通过", () => {
    const before = renderContext(layers, 100_000).text;
    const r = renderContext(layers, 2000);
    expect(r.compactedL4).toBeGreaterThan(0);
    expect(r.text.length).toBeLessThan(before.length);
    expect(verifyCompaction(before, r.text, layers.L1).ok).toBe(true);
  });

  it("压缩后丢了 evidenceId → 校验失败", () => {
    const before = renderContext(layers, 100_000).text;
    const broken = before.replace("ev_0001aaaa", "");
    const c = verifyCompaction(before, broken, layers.L1);
    expect(c.ok).toBe(false);
    expect(c.missingEvidenceIds).toEqual(["ev_0001aaaa"]);
  });

  it("约束被压缩改写（'不能修改生产配置' → '修改生产配置'）→ 校验失败", () => {
    const before = renderContext(layers, 100_000).text;
    const c = verifyCompaction(before, before.replace("不能修改生产配置", "修改生产配置"), layers.L1);
    expect(c.brokenConstraints).toEqual(["不能修改生产配置"]);
  });

  it("压缩后丢了数字 → 校验失败", () => {
    const c = verifyCompaction("卡了 40 分钟", "卡了很久", []);
    expect(c.missingNumbers).toEqual([40]);
  });
});
