import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "./index.js";

describe("@marketpilot/adapter-big-market 冒烟测试", () => {
  it("包能被加载并导出包名", () => {
    expect(PACKAGE_NAME).toBe("@marketpilot/adapter-big-market");
  });
});
