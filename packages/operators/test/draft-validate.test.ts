import type { StrategyDraft, ValidationIssue } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { validateDraft, worstCaseBreakdown, worstCaseCostFen } from "../src/index.js";
import { CTX, goodDraft } from "./fixtures/drafts.js";

// 配置 Copilot 的确定性校验 V1–V7（design.md §确定性校验器；plan-phase2.md M10）

const codes = (issues: ValidationIssue[], severity?: "ERROR" | "WARN") =>
  issues.filter((i) => !severity || i.severity === severity).map((i) => i.code);

function check(patch: (d: StrategyDraft) => void, ctx = CTX) {
  const d = goodDraft();
  patch(d);
  return validateDraft(d, ctx);
}

describe("合法草案", () => {
  it("没有 ERROR；空黑名单只提示一句", () => {
    const r = validateDraft(goodDraft(), CTX);
    expect(codes(r.issues, "ERROR")).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe("V1 结构", () => {
  it("字段缺失、类型不对：只报 V1，不再往下校验", () => {
    const d = goodDraft() as unknown as Record<string, unknown>;
    delete d["awards"];
    const r = validateDraft(d, CTX);
    expect(r.ok).toBe(false);
    expect(r.issues.every((i) => i.rule === "V1")).toBe(true);
    expect(r.issues[0]!.path).toBe("awards");
  });

  it("同一个奖品出现两次、两棵树同名", () => {
    expect(codes(check((d) => d.awards.push({ ...d.awards[1]! })).issues)).toContain("DUPLICATE_AWARD");
    expect(codes(check((d) => d.trees.push({ ...d.trees[0]! })).issues)).toContain("DUPLICATE_TREE");
  });
});

describe("V2 概率", () => {
  it("小数位数超过最小概率时会被底座截断", () => {
    // 最小 0.03 → 查找表 100 格；0.065 只能占 6 格
    const r = check((d) => {
      d.awards = d.awards.slice(0, 3);
      d.awards[0]!.rate = 0.905;
      d.awards[1]!.rate = 0.065;
      d.awards[2]!.rate = 0.03;
    });
    const issues = r.issues.filter((i) => i.code === "RATE_TRUNCATED");
    expect(issues.map((i) => i.path)).toEqual(["awards[0].rate", "awards[1].rate"]);
    expect(issues[1]!.message).toContain("截成 6%");
  });

  it("最小概率位数够细时不截断", () => {
    const r = check((d) => {
      d.awards[0]!.rate = 0.895;
      d.awards[1]!.rate = 0.065;
      d.awards[2]!.rate = 0.035;
      d.awards[3]!.rate = 0.005;
    });
    expect(codes(r.issues, "ERROR")).not.toContain("RATE_TRUNCATED");
  });

  it("概率和不等于 1", () => {
    const r = check((d) => (d.awards[0]!.rate = 0.8));
    expect(codes(r.issues, "ERROR")).toContain("RATE_SUM");
    expect(r.issues.find((i) => i.code === "RATE_SUM")!.message).toContain("0.9");
  });

  it("超过万分之一的精度", () => {
    const r = check((d) => {
      d.awards[0]!.rate = 0.89995;
      d.awards[1]!.rate = 0.06005;
    });
    const issue = r.issues.find((i) => i.code === "RATE_PRECISION");
    expect(issue?.path).toBe("awards[0].rate");
    expect(codes(r.issues, "ERROR")).toContain("RATE_PRECISION");
  });

  it("浮点误差不算错：0.1 + 0.2 这类和也能精确判断", () => {
    const r = check((d) => {
      d.awards[0]!.rate = 0.7;
      d.awards[1]!.rate = 0.1;
      d.awards[2]!.rate = 0.1;
      d.awards[3]!.rate = 0.1;
    });
    expect(codes(r.issues)).not.toContain("RATE_SUM");
  });
});

describe("V3 预算", () => {
  it("最坏成本 = 有库存奖品按最高成本 + 每次抽奖都拿最贵的兜底", () => {
    // 102: 2000×500 + 103: 500×1000 + 104: 50×2000 = 160 万；兜底 101：20 万人 × 10 次 × 100 分 = 2 亿
    expect(worstCaseCostFen(goodDraft(), CTX)).toBe(1_600_000 + 200_000_000);
  });

  it("超预算报错，并写出最坏成本和预算", () => {
    const r = validateDraft(goodDraft(), { ...CTX, budgetFen: 100_000_000 });
    const issue = r.issues.find((i) => i.code === "BUDGET_EXCEEDED");
    expect(issue?.severity).toBe("ERROR");
    expect(issue?.message).toContain("2,016,000");
    // 构成和可执行的上限：(100 万元 − 1.6 万元) / 200 万次 = 49 分
    expect(issue?.message).toContain("有库存奖品发完 16,000 元");
    expect(issue?.message).toContain("不能超过 49 分");
  });

  it("最坏成本构成", () => {
    const b = worstCaseBreakdown(goodDraft(), CTX);
    expect(b).toEqual({ stockedFen: 1_600_000, weightTierFen: 0, fallbackFen: 200_000_000, draws: 2_000_000, fallbackMaxFen: 100, totalFen: 201_600_000 });
  });

  it("权重档位抽中的奖品不扣库存：按每人最多命中一次计入最坏成本，并提示", () => {
    const d = goodDraft();
    d.weightTiers = [{ threshold: 10, awardIds: [103, 104] }];
    // 20 万人在第 10 次各命中一次，最贵 2000 分
    expect(worstCaseCostFen(d, CTX)).toBe(201_600_000 + 200_000 * 2000);
    const r = validateDraft(d, CTX);
    expect(codes(r.issues, "WARN")).toContain("WEIGHT_BYPASSES_STOCK");
    expect(codes(r.issues, "ERROR")).toContain("BUDGET_EXCEEDED");
  });
});

describe("V4 规则树", () => {
  const tree = (d: StrategyDraft, id: string) => d.trees.find((t) => t.treeId === id)!;

  it("库存扣减成功连到兜底（第一阶段的真实缺陷）", () => {
    const r = check((d) => tree(d, "base").edges.push({ from: "RULE_STOCK", to: "RULE_LUCK_AWARD", when: "TAKE_OVER" }));
    expect(codes(r.issues, "ERROR")).toContain("STOCK_SUCCESS_TO_FALLBACK");
  });

  it("次数锁放行后直接连到兜底（底座种子 tree_lock_3 的缺陷）", () => {
    const r = check((d) => {
      const t = tree(d, "lock2");
      t.edges = t.edges.filter((e) => !(e.from === "RULE_LOCK" && e.when === "ALLOW"));
      t.edges.push({ from: "RULE_LOCK", to: "RULE_LUCK_AWARD", when: "ALLOW" });
    });
    expect(codes(r.issues, "ERROR")).toContain("LOCK_PASS_TO_FALLBACK");
  });

  it("库存扣减成功后还连到别的节点：奖品会被覆盖", () => {
    const r = check((d) => {
      const t = tree(d, "lock2");
      t.edges.push({ from: "RULE_STOCK", to: "RULE_LOCK", when: "TAKE_OVER" });
    });
    expect(codes(r.issues, "ERROR")).toContain("STOCK_SUCCESS_NOT_TERMINAL");
  });

  it("次数锁接管没有去向：抽奖拿不到任何奖品", () => {
    const r = check((d) => {
      const t = tree(d, "lock2");
      t.edges = t.edges.filter((e) => !(e.from === "RULE_LOCK" && e.when === "TAKE_OVER"));
    });
    const issue = r.issues.find((i) => i.code === "MISSING_BRANCH");
    expect(issue?.path).toBe("trees[1]");
    expect(issue?.message).toContain("TAKE_OVER");
  });

  it("库存不足没有去向", () => {
    const r = check((d) => (tree(d, "base").edges = []));
    expect(codes(r.issues, "ERROR")).toContain("MISSING_BRANCH");
  });

  it("成环、悬空连线、根节点不存在、同一出口两条线", () => {
    expect(
      codes(check((d) => tree(d, "lock2").edges.push({ from: "RULE_LUCK_AWARD", to: "RULE_LOCK", when: "TAKE_OVER" })).issues),
    ).toEqual(expect.arrayContaining(["CYCLE", "FALLBACK_NOT_TERMINAL"]));
    expect(
      codes(check((d) => tree(d, "base").edges.push({ from: "RULE_LOCK", to: "RULE_STOCK", when: "ALLOW" })).issues),
    ).toContain("DANGLING_EDGE");
    expect(codes(check((d) => (tree(d, "base").root = "RULE_LOCK")).issues)).toContain("MISSING_ROOT");
    expect(
      codes(check((d) => tree(d, "base").edges.push({ from: "RULE_STOCK", to: "RULE_STOCK", when: "ALLOW" })).issues),
    ).toContain("DUPLICATE_EDGE");
  });

  it("兜底节点没配奖品、次数锁没配次数、同一种节点出现两次", () => {
    expect(codes(check((d) => delete tree(d, "base").nodes[1]!.fallback).issues)).toContain("FALLBACK_MISSING");
    expect(codes(check((d) => delete tree(d, "lock2").nodes[0]!.lockCount).issues)).toContain("LOCK_COUNT_MISSING");
    expect(codes(check((d) => tree(d, "base").nodes.push({ key: "RULE_STOCK" })).issues)).toContain("DUPLICATE_NODE");
  });

  it("走不到的节点只提示", () => {
    const r = check((d) => tree(d, "base").nodes.push({ key: "RULE_LOCK", lockCount: 1 }));
    expect(codes(r.issues, "WARN")).toContain("UNREACHABLE_NODE");
    expect(r.ok).toBe(true);
  });
});

describe("V5 引用完整性", () => {
  it("奖品不在目录、没有发放实现", () => {
    expect(codes(check((d) => (d.awards[1]!.awardId = 999)).issues, "ERROR")).toContain("AWARD_NOT_IN_CATALOG");
    expect(codes(check((d) => (d.awards[1]!.awardId = 105)).issues, "WARN")).toContain("AWARD_NOT_DELIVERABLE");
  });

  it("奖品指向不存在的树；有树没人用", () => {
    expect(codes(check((d) => (d.awards[1]!.treeId = "nope")).issues, "ERROR")).toContain("TREE_NOT_FOUND");
    expect(
      codes(check((d) => d.awards.forEach((a) => (a.treeId = "base"))).issues, "WARN"),
    ).toContain("UNUSED_TREE");
  });

  it("兜底奖品、黑名单奖品必须在奖品池里（底座发奖时按策略查奖品）", () => {
    expect(
      codes(check((d) => (d.trees[0]!.nodes[1]!.fallback!.awardId = 104 + 1)).issues, "ERROR"),
    ).toContain("FALLBACK_NOT_IN_POOL");
    expect(codes(check((d) => (d.blacklist = { awardId: 999, userIds: [] })).issues, "ERROR")).toContain(
      "BLACKLIST_AWARD_NOT_IN_POOL",
    );
  });

  it("权重档位：奖品要在池里、门槛严格递增、门槛超过每人上限只提示", () => {
    expect(
      codes(check((d) => (d.weightTiers = [{ threshold: 5, awardIds: [999] }])).issues, "ERROR"),
    ).toContain("WEIGHT_AWARD_NOT_IN_POOL");
    expect(
      codes(
        check(
          (d) =>
            (d.weightTiers = [
              { threshold: 5, awardIds: [103] },
              { threshold: 5, awardIds: [104] },
            ]),
        ).issues,
        "ERROR",
      ),
    ).toContain("WEIGHT_THRESHOLD_NOT_INCREASING");
    expect(
      codes(check((d) => (d.weightTiers = [{ threshold: 50, awardIds: [103] }])).issues, "WARN"),
    ).toContain("WEIGHT_THRESHOLD_UNREACHABLE");
  });

  it("没有黑名单规则：风险名单没法生效，提示", () => {
    expect(codes(check((d) => (d.blacklist = null)).issues, "WARN")).toContain("BLACKLIST_MISSING");
  });

  it("兜底积分范围：反了报错；不是随机积分奖品只提示", () => {
    expect(
      codes(check((d) => (d.trees[0]!.nodes[1]!.fallback = { awardId: 101, creditMin: 50, creditMax: 10 })).issues, "ERROR"),
    ).toContain("FALLBACK_CREDIT_RANGE");
    expect(
      codes(check((d) => (d.trees[0]!.nodes[1]!.fallback = { awardId: 102, creditMin: 1, creditMax: 10 })).issues, "WARN"),
    ).toContain("FALLBACK_CREDIT_NOT_APPLICABLE");
  });
});

describe("V6 装配可行性", () => {
  it("权重档位里的概率会按档位内重新归一，提示实际概率", () => {
    const r = check((d) => (d.weightTiers = [{ threshold: 5, awardIds: [103, 104] }]));
    const issue = r.issues.find((i) => i.code === "TIER_RENORMALIZED");
    expect(issue?.severity).toBe("WARN");
    // 103: 300 格、104: 100 格 → 档位内 75% / 25%
    expect(issue?.message).toContain("75%");
  });

  it("最小概率小于 0.001 时底座走区间表（O(log n)），提示会落空", () => {
    const r = check((d) => {
      d.awards[0]!.rate = 0.9095;
      d.awards[3]!.rate = 0.0005;
    });
    const issue = r.issues.find((i) => i.code === "ALGORITHM_OLOGN");
    expect(issue?.severity).toBe("WARN");
    expect(issue?.message).toContain("100000");
    expect(r.ok).toBe(true);
  });


});

describe("V7 运行中活动", () => {
  const running = (cur: StrategyDraft) => ({ ...CTX, running: { current: cur } });

  it("补库存、延期、名单增删允许", () => {
    const cur = goodDraft();
    const next = goodDraft();
    next.awards[1]!.stock += 100;
    next.endAt = "2026-11-12T16:00:00Z";
    next.blacklist = { awardId: 101, userIds: ["u1"] };
    const r = validateDraft(next, running(cur));
    expect(codes(r.issues).filter((c) => c.startsWith("FROZEN") || c.startsWith("STOCK") || c.startsWith("END"))).toEqual([]);
  });

  it("改概率、改规则树、换奖品都冻结", () => {
    const cur = goodDraft();
    const next = goodDraft();
    next.awards[0]!.rate = 0.89;
    next.awards[1]!.rate = 0.07;
    next.trees[1]!.nodes[0]!.lockCount = 3;
    const r = validateDraft(next, running(cur));
    const frozen = r.issues.filter((i) => i.code === "FROZEN_CHANGE").map((i) => i.path);
    expect(frozen).toEqual(expect.arrayContaining(["awards[0].rate", "awards[1].rate", "trees[1].nodes[0].lockCount"]));
  });

  it("减库存、提前结束都拒绝", () => {
    const cur = goodDraft();
    const next = goodDraft();
    next.awards[1]!.stock -= 1;
    next.endAt = "2026-11-11T10:00:00Z";
    const r = validateDraft(next, running(cur));
    expect(codes(r.issues, "ERROR")).toEqual(expect.arrayContaining(["STOCK_DECREASE", "END_EARLIER"]));
  });
});
