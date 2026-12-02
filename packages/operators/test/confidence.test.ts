import { describe, expect, it } from "vitest";
import { computeConfidence, downgrade } from "../src/index.js";

describe("置信度（design.md §输出校验 ④）", () => {
  it.each([
    [[1, 2, 4], [], "high"],
    [[1, 3], [], "medium"],
    [[1, 2], [], "low"],
    [[], [], "low"],
    [[4], ["MQ 堆积量未查到"], "medium"],
    [[3, 2], ["x"], "low"],
    [[2], ["x"], "low"],
  ] as const)("等级 %j、unknowns %j → %s", (levels, unknowns, want) => {
    expect(computeConfidence([...levels], [...unknowns])).toBe(want);
  });

  it("降一档：high→medium→low→low", () => {
    expect(downgrade("high")).toBe("medium");
    expect(downgrade("medium")).toBe("low");
    expect(downgrade("low")).toBe("low");
  });
});
