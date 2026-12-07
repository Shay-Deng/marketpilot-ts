// ESLint flat config（全仓库唯一一份）
// 依赖方向见 docs/design.md §总体架构、§实现蓝图/仓库结构，以及 CLAUDE.md 硬约束 2
import { existsSync } from "node:fs";
import path from "node:path";
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

// 各受限包允许依赖的内部包（白名单），名字不带 @marketpilot/ 前缀
const BOUNDARIES = [
  {
    // agents 只能依赖 contracts、harness、operators；adapter 由 apps/worker 在组合根注入
    files: ["packages/agents/**"],
    allow: ["contracts", "harness", "operators"],
    message:
      "agents 只能依赖 @marketpilot/contracts、harness、operators（CLAUDE.md 硬约束 2）。adapter 由 apps/worker 注入。",
  },
  {
    // 固定工作流（工单分诊、规则答疑）和 agents 同一条依赖规则（design.md §工作流④ 代码位置）
    files: ["packages/workflows/**"],
    allow: ["contracts", "harness", "operators"],
    message: "workflows 只能依赖 @marketpilot/contracts、harness、operators，和 agents 同一条规则。adapter 由 apps/worker 注入。",
  },
  {
    // contracts 是最底层的公共契约，不依赖任何内部包
    files: ["packages/contracts/**"],
    allow: [],
    message: "contracts 是最底层的公共契约，不能依赖任何 @marketpilot 内部包。",
  },
  {
    // operators 是纯函数算子，只能依赖 contracts，不能碰 harness 和 adapter
    files: ["packages/operators/**"],
    allow: ["contracts"],
    message: "operators 是纯函数算子，只能依赖 @marketpilot/contracts，不能依赖 harness 或 adapter。",
  },
];

// 把白名单转成正则：匹配所有不在白名单里的 @marketpilot/* 导入（含子路径）
function forbiddenRegex(allow) {
  if (allow.length === 0) return "^@marketpilot/";
  return `^@marketpilot/(?!(?:${allow.join("|")})(?:/|$))`;
}

// 从文件所在目录向上找最近的 package.json，所在目录就是包根
const packageRootCache = new Map();
function findPackageRoot(fileDir) {
  if (packageRootCache.has(fileDir)) return packageRootCache.get(fileDir);
  let dir = fileDir;
  for (;;) {
    if (existsSync(path.join(dir, "package.json"))) break;
    const parent = path.dirname(dir);
    if (parent === dir) {
      dir = null;
      break;
    }
    dir = parent;
  }
  packageRootCache.set(fileDir, dir);
  return dir;
}

// 取出 import 语句里的字符串路径；不是字面量（动态拼接）时返回 null
function literalSource(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

// 本仓库自带的边界规则，补内置 no-restricted-imports 覆盖不到的两种情况：
// 1. 相对路径穿出本包（例如 ../../adapter-fake/src）
// 2. 动态 import() 和 require() 引入白名单外的内部包
const noImportOutsidePackage = {
  meta: {
    type: "problem",
    docs: { description: "禁止相对路径穿出本包，禁止动态引入白名单外的内部包" },
    schema: [
      {
        type: "object",
        properties: {
          allow: { type: "array", items: { type: "string" } },
          message: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      outside: "相对路径 '{{source}}' 穿出了本包（{{root}}）。跨包请通过包名引入。",
      forbidden: "不允许引入 '{{source}}'。{{message}}",
    },
  },
  create(context) {
    const options = context.options[0];
    const pattern = options?.allow ? new RegExp(forbiddenRegex(options.allow)) : null;
    const fileDir = path.dirname(context.filename);
    const root = findPackageRoot(fileDir);

    function check(sourceNode, isDynamic) {
      const source = literalSource(sourceNode);
      if (source === null) return;
      if (source.startsWith(".")) {
        if (!root) return;
        const resolved = path.resolve(fileDir, source);
        const rel = path.relative(root, resolved);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          context.report({
            node: sourceNode,
            messageId: "outside",
            data: { source, root: path.basename(root) },
          });
        }
        return;
      }
      // 静态 import 由内置 no-restricted-imports 负责，这里只管动态引入
      if (isDynamic && pattern?.test(source)) {
        context.report({
          node: sourceNode,
          messageId: "forbidden",
          data: { source, message: options?.message ?? "" },
        });
      }
    }

    return {
      ImportDeclaration: (node) => check(node.source, false),
      ExportAllDeclaration: (node) => check(node.source, false),
      ExportNamedDeclaration: (node) => check(node.source, false),
      ImportExpression: (node) => check(node.source, true),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          check(node.arguments[0], true);
        }
      },
    };
  },
};

const marketpilotPlugin = {
  meta: { name: "eslint-plugin-marketpilot-local" },
  rules: { "no-import-outside-package": noImportOutsidePackage },
};

export default defineConfig(
  {
    ignores: ["**/node_modules/**", "**/dist/**", "**/coverage/**", "reports/**"],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node },
    },
    plugins: { marketpilot: marketpilotPlugin },
    rules: {
      // 所有包都不允许用相对路径穿出本包
      "marketpilot/no-import-outside-package": "error",
      // 下划线开头的变量表示刻意不用（例如解构时丢弃字段）
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_" },
      ],
    },
  },
  // 依赖方向边界：静态 import 用内置 no-restricted-imports，动态引入用本地规则
  ...BOUNDARIES.map(({ files, allow, message }) => ({
    files,
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ regex: forbiddenRegex(allow), message }] },
      ],
      "marketpilot/no-import-outside-package": ["error", { allow, message }],
    },
  })),
);
