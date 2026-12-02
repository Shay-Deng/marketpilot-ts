import { describe, expect, it } from "vitest";
import { loadOntology, OntologyError } from "../src/index.js";
import { DEFAULT_YAML, ontology } from "./helpers.js";

describe("链路本体加载器", () => {
  it("默认本体有 8 个阶段、按 S1→S8 排列，参数带默认值", () => {
    expect(ontology.stages.map((s) => s.id)).toEqual(["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"]);
    expect(ontology.params).toMatchObject({ awardTaskTimeoutMin: 5, writebackWindowSec: 60, holdReviewGraceMin: 10 });
    expect(ontology.params.correlatedUsersMin).toBe(3);
  });

  it("每条不变量都能查到所属阶段", () => {
    expect(ontology.invariantStage.get("S7.task_completes_within_T")).toBe("S7");
    expect(ontology.invariantStage.size).toBe(11);
  });

  it("不是合法 YAML 时报 OntologyError", () => {
    expect(() => loadOntology("stages: [")).toThrow(OntologyError);
  });

  it("引用了没有实现的不变量 id 时拒绝", () => {
    const bad = DEFAULT_YAML.replace("S1.deduct_has_order", "S1.unknown_rule");
    expect(() => loadOntology(bad)).toThrow(/S1.unknown_rule/);
  });

  it("阶段缺失或顺序不对时拒绝", () => {
    const parsed = DEFAULT_YAML.replace(/ {2}- id: S8[\s\S]*$/, "");
    expect(() => loadOntology(parsed)).toThrow(/S1–S8/);
  });

  it("参数为负数时拒绝", () => {
    expect(() => loadOntology(DEFAULT_YAML.replace("awardTaskTimeoutMin: 5", "awardTaskTimeoutMin: -1"))).toThrow(
      OntologyError,
    );
  });

  it("预期结果的 when 不是该不变量支持的取值时拒绝", () => {
    expect(() => loadOntology(DEFAULT_YAML.replace("- when: BLACKLIST", "- when: VIP"))).toThrow(/VIP/);
  });
});
