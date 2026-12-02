// 边界规则自测（docs/plan.md M0 验收）
// 临时往 packages/agents/rca/src/ 写入违规 import，期望 eslint 以非 0 退出且命中边界规则；
// 再写一个合法 import 作对照，期望通过。最后删掉所有临时文件。
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rcaSrc = path.join(repoRoot, "packages/agents/rca/src");
const eslintBin = path.join(repoRoot, "node_modules/.bin/eslint");

// 每个用例：写入的代码、期望命中的规则（null 表示期望 lint 通过）
const cases = [
  {
    name: "静态 import adapter-fake",
    code: 'import "@marketpilot/adapter-fake";\n',
    expectRule: "no-restricted-imports",
  },
  {
    name: "type import adapter-big-market",
    code: 'import type { PACKAGE_NAME } from "@marketpilot/adapter-big-market";\nexport type X = typeof PACKAGE_NAME;\n',
    expectRule: "no-restricted-imports",
  },
  {
    name: "动态 import() adapter-fake",
    code: 'export const load = () => import("@marketpilot/adapter-fake");\n',
    expectRule: "marketpilot/no-import-outside-package",
  },
  {
    name: "相对路径穿出本包",
    code: 'export * from "../../../adapter-fake/src/index.js";\n',
    expectRule: "marketpilot/no-import-outside-package",
  },
  {
    name: "import apps/worker",
    code: 'import "@marketpilot/worker";\n',
    expectRule: "no-restricted-imports",
  },
  {
    name: "对照：import contracts（应通过）",
    code: 'import "@marketpilot/contracts";\n',
    expectRule: null,
  },
];

let failed = 0;
for (const [i, c] of cases.entries()) {
  const file = path.join(rcaSrc, `__boundary_selftest_${i}__.ts`);
  try {
    writeFileSync(file, c.code);
    const res = spawnSync(eslintBin, ["--format", "json", file], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    // eslint 退出码：0 无错误，1 有 lint 错误，2 配置或运行出错
    if (res.status === 2 || res.status === null) {
      console.error(`✗ ${c.name}：eslint 运行出错\n${res.stderr}`);
      failed++;
      continue;
    }
    const ruleIds = JSON.parse(res.stdout).flatMap((r) => r.messages.map((m) => m.ruleId));
    const ok =
      c.expectRule === null
        ? res.status === 0
        : res.status !== 0 && ruleIds.includes(c.expectRule);
    const got = res.status === 0 ? "通过" : `失败（exit ${res.status}，规则 ${ruleIds.join(", ")}）`;
    console.log(`${ok ? "✓" : "✗"} ${c.name}：eslint ${got}`);
    if (!ok) failed++;
  } finally {
    rmSync(file, { force: true });
  }
}

if (failed > 0) {
  console.error(`\n边界规则自测失败：${failed}/${cases.length} 个用例不符合预期`);
  process.exit(1);
}
console.log(`\n边界规则自测通过：${cases.length} 个用例全部符合预期（违规 import 均被 lint 拦下）`);
