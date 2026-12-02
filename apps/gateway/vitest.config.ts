import { defineConfig } from "vitest/config";

// 默认单测不跑集成测试（需要 dev compose）；集成测试用 pnpm test:takeover
export default defineConfig({
  test: { exclude: ["**/node_modules/**", "**/*.int.test.ts"], passWithNoTests: true },
});
