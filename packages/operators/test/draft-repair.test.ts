import { describe, expect, it } from "vitest";
import { fillFallbackRate } from "../src/index.js";
import { goodDraft } from "./fixtures/drafts.js";

describe("兜底概率补齐", () => {
  it("其他奖品概率之和不足 1：兜底奖品补成余数", () => {
    const d = goodDraft();
    d.awards[0]!.rate = 0.5;
    const r = fillFallbackRate(d);
    expect(r.filled).toEqual({ awardId: 101, from: 0.5, to: 0.9 });
    expect(r.draft.awards[0]!.rate).toBe(0.9);
    // 原草案不变
    expect(d.awards[0]!.rate).toBe(0.5);
  });

  it("已经正好是 1：不动", () => {
    const r = fillFallbackRate(goodDraft());
    expect(r.filled).toBeNull();
  });

  it("其他奖品已经占满或超过 1：不动，交给校验报错", () => {
    const d = goodDraft();
    d.awards[1]!.rate = 0.97;
    expect(fillFallbackRate(d).filled).toBeNull();
  });

  it("浮点误差不影响：按万分之一的整数算", () => {
    const d = goodDraft();
    d.awards[0]!.rate = 0;
    d.awards[1]!.rate = 0.07;
    d.awards[2]!.rate = 0.02;
    d.awards[3]!.rate = 0.01;
    expect(fillFallbackRate(d).draft.awards[0]!.rate).toBe(0.9);
  });

  it("兜底奖品不在奖池里、或有两个兜底奖品：不动", () => {
    const d = goodDraft();
    d.awards = d.awards.filter((a) => a.awardId !== 101);
    expect(fillFallbackRate(d).filled).toBeNull();
    const d2 = goodDraft();
    d2.trees[1]!.nodes.find((n) => n.fallback)!.fallback!.awardId = 102;
    expect(fillFallbackRate(d2).filled).toBeNull();
  });

  it("其他概率超过 4 位小数：不动", () => {
    const d = goodDraft();
    d.awards[1]!.rate = 0.06001;
    expect(fillFallbackRate(d).filled).toBeNull();
  });
});
