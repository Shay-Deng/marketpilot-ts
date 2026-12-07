import { describe, expect, it } from "vitest";
import { recallAtK, reciprocalRank } from "../src/metrics.js";
import { rewriteQuery } from "../src/rewrite.js";
import { rrf } from "../src/rrf.js";
import { tokenize, toTsQuery, toTsVector } from "../src/segment.js";

describe("tokenize：Intl.Segmenter 分词 + 汉字二元组", () => {
  it("英文码、表名整串保留，转小写", () => {
    const t = tokenize("AWARD_TASK_STUCK 出现在 user_award_record 表");
    expect(t).toContain("award_task_stuck");
    expect(t).toContain("user_award_record");
  });

  it("汉字串补二元组：分词器把「解锁」切开时也能命中", () => {
    const t = tokenize("抽满3次才解锁");
    expect(t).toContain("解锁");
    expect(t).toContain("3");
  });

  it("去掉单字和常见虚词", () => {
    const t = tokenize("我的奖品为啥没到");
    expect(t).not.toContain("我");
    expect(t).not.toContain("的");
    expect(t).toContain("奖品");
  });

  it("tsvector / tsquery 字面量：单引号和反斜杠转义，空查询给 null", () => {
    expect(toTsVector(["a'b", "c\\d"])).toBe("'a''b':1 'c\\\\d':2");
    expect(toTsQuery(["奖品", "解锁", "奖品"])).toBe("'奖品' | '解锁'");
    expect(toTsQuery([])).toBeNull();
  });
});

describe("rrf：按名次融合，不看两路分数", () => {
  it("两路都靠前的排第一，只在一路的按名次", () => {
    const out = rrf({ keyword: ["a", "b", "c"], vector: ["b", "d", "a"] }, 60);
    expect(out.map((x) => x.id)).toEqual(["b", "a", "d", "c"]);
    expect(out[0]!.ranks).toEqual({ keyword: 2, vector: 1 });
    expect(out[0]!.score).toBeCloseTo(1 / 62 + 1 / 61, 10);
  });

  it("同分按首次出现的路序和名次稳定排序", () => {
    const out = rrf({ keyword: ["x"], vector: ["y"] }, 60);
    expect(out.map((x) => x.id)).toEqual(["x", "y"]);
  });

  it("一路里重复的 id 只按第一次出现算", () => {
    const out = rrf({ keyword: ["a", "a", "b"] }, 60);
    expect(out.map((x) => x.id)).toEqual(["a", "b"]);
    expect(out[1]!.ranks).toEqual({ keyword: 3 });
  });
});

describe("rewriteQuery：抽实体做精确过滤、口语改规范说法", () => {
  it("抽出活动 id、故障码、表名、阶段", () => {
    const r = rewriteQuery("活动 100301 出现 AWARD_TASK_STUCK，查 user_award_record 和 S7");
    expect(r.activityIds).toEqual(["100301"]);
    expect(r.exactKeys).toEqual(expect.arrayContaining(["AWARD_TASK_STUCK", "user_award_record", "S7"]));
  });

  it("口语改写追加规范说法，原文保留", () => {
    const r = rewriteQuery("为啥没给我发奖");
    expect(r.text).toContain("为啥没给我发奖");
    expect(r.text).toContain("奖品发放失败原因");
    const r2 = rewriteQuery("大奖怎么一直抽不到");
    expect(r2.text).toContain("解锁");
  });

  it("没有实体时为空", () => {
    const r = rewriteQuery("规则看不懂");
    expect(r.exactKeys).toEqual([]);
    expect(r.activityIds).toEqual([]);
  });
});

describe("召回指标", () => {
  it("Recall@K：期望段落里有几个进了前 K", () => {
    expect(recallAtK(["a", "b", "c"], ["c", "z"], 2)).toBe(0);
    expect(recallAtK(["a", "b", "c"], ["c", "z"], 3)).toBe(0.5);
    expect(recallAtK(["a"], [], 5)).toBe(1);
  });

  it("MRR：第一个命中名次的倒数", () => {
    expect(reciprocalRank(["a", "b", "c"], ["c"])).toBeCloseTo(1 / 3);
    expect(reciprocalRank(["a"], ["x"])).toBe(0);
  });
});
