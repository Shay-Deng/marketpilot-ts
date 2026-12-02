// agents 包依赖检查（docs/plan.md §3 #24）
// ESLint 只看源码；这里再看 package.json：agents 的直接依赖只能是白名单里的内部包，
// 并且沿 workspace 依赖图传递下去也不能到达任何 adapter 或 apps。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED = new Set(["@marketpilot/contracts", "@marketpilot/harness", "@marketpilot/operators"]);
// 传递依赖里也不允许出现的包
const FORBIDDEN_TRANSITIVE = /^@marketpilot\/(adapter-|gateway$|worker$|web$)/;
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

// 和 pnpm-workspace.yaml 保持一致
const WORKSPACE_DIRS = ["apps", "packages", "packages/agents", "tools"];

function readPkg(dir) {
  const file = path.join(dir, "package.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

// 收集 workspace 里所有包：包名 → { dir, pkg }
const workspace = new Map();
for (const base of WORKSPACE_DIRS) {
  const abs = path.join(repoRoot, base);
  if (!existsSync(abs)) continue;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(abs, entry.name);
    const pkg = readPkg(dir);
    if (pkg?.name) workspace.set(pkg.name, { dir, pkg });
  }
}

function internalDeps(pkg) {
  return DEP_FIELDS.flatMap((f) => Object.keys(pkg[f] ?? {})).filter((n) => n.startsWith("@marketpilot/"));
}

const errors = [];
for (const [name, { dir, pkg }] of workspace) {
  if (path.dirname(dir) !== path.join(repoRoot, "packages/agents")) continue;

  // 直接依赖：只能是白名单
  for (const dep of internalDeps(pkg)) {
    if (!ALLOWED.has(dep)) errors.push(`${name} 直接依赖了 ${dep}（只允许 ${[...ALLOWED].join("、")}）`);
  }

  // 传递依赖：广度优先遍历 workspace 依赖图，记录路径
  const queue = internalDeps(pkg).map((d) => [d, [name, d]]);
  const seen = new Set();
  while (queue.length > 0) {
    const [dep, trail] = queue.shift();
    if (seen.has(dep)) continue;
    seen.add(dep);
    if (FORBIDDEN_TRANSITIVE.test(dep)) errors.push(`${name} 经由 ${trail.join(" → ")} 依赖到了 ${dep}`);
    const next = workspace.get(dep);
    if (next) for (const d of internalDeps(next.pkg)) queue.push([d, [...trail, d]]);
  }
}

if (errors.length > 0) {
  console.error("agents 包依赖检查失败：\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log("agents 包依赖检查通过");
