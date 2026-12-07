import { describe, expect, it } from "vitest";
import { EXTRACT_FN } from "../src/schemas.js";

describe("抽取结果整理", () => {
  it("省略的字段补 null，数组给 null 的当空数组", () => {
    const raw = { intent: "CREATE", activityId: null, questions: null, spec: { name: "x", budgetFen: 3000000, prizes: null, audienceNotes: null } };
    const r = EXTRACT_FN.schema.parse(EXTRACT_FN.normalize!(raw));
    expect(r.spec.prizes).toEqual([]);
    expect(r.spec.audienceNotes).toEqual([]);
    expect(r.questions).toEqual([]);
    expect(r.awardId).toBeNull();
    expect(r.spec.endAt).toBeNull();
  });
});

describe("给模型看的示例草案", () => {
  it("本身必须通过 V1–V7（不能教坏模型）", async () => {
    const { validateDraft } = await import("@marketpilot/operators");
    const { EXAMPLE_DRAFT, EXAMPLE_SPEC } = await import("../src/example.js");
    const catalog = [
      { awardId: 101, awardKey: "user_credit_random", config: "1,100", desc: "随机积分", deliverable: true, randomCredit: true },
      { awardId: 102, awardKey: "openai_use_count", config: "5", desc: "5次使用", deliverable: true, randomCredit: false },
      { awardId: 103, awardKey: "openai_use_count", config: "10", desc: "10次使用", deliverable: true, randomCredit: false },
    ];
    const r = validateDraft(EXAMPLE_DRAFT, { budgetFen: EXAMPLE_SPEC.budgetFen, participants: EXAMPLE_SPEC.expectedParticipants, maxDrawsPerUser: EXAMPLE_SPEC.maxDrawsPerUser, catalog });
    expect(r.issues.filter((i) => i.severity === "ERROR")).toEqual([]);
  });
});
