// 装配对照（plan-phase2.md M11）：TS 里的装配算法（operators/raffle-armory）和底座真实装配出的查找表逐格比对。
// 用法：node --import tsx scripts/armory-check.mjs <strategyId> [<strategyId> ...]
// 读本机叠加层的容器：MySQL 取奖品概率，agent-adapter 取 Redis 里的查找表（令牌只在容器里用，不打印）
import { execFileSync } from "node:child_process";
import { buildArmoryTable } from "../packages/operators/src/index.ts";

const ids = process.argv.slice(2).filter((x) => /^\d+$/.test(x));
if (ids.length === 0) {
  console.error("用法：node --import tsx scripts/armory-check.mjs <strategyId> ...");
  process.exit(2);
}
const MYSQL = process.env.MYSQL_CONTAINER ?? "marketpilot-mysql-1";
const ADAPTER = process.env.ADAPTER_CONTAINER ?? "marketpilot-agent-adapter-1";
const ROOT_PW = process.env.BASE_MYSQL_ROOT_PASSWORD ?? "123456";

let failed = 0;
for (const sid of ids) {
  const tsv = execFileSync("docker", ["exec", "-e", `MYSQL_PWD=${ROOT_PW}`, MYSQL, "mysql", "-uroot", "-N", "-B", "big_market", "-e", `SELECT award_id, award_rate FROM strategy_award WHERE strategy_id = ${sid} ORDER BY sort`], { encoding: "utf8" });
  const awards = tsv.trim().split("\n").filter(Boolean).map((l) => {
    const [id, rate] = l.split("\t");
    return { awardId: Number(id), rate: Number(rate) };
  });
  if (awards.length === 0) {
    console.log(`策略 ${sid}：底座里没有奖品`);
    failed++;
    continue;
  }
  const raw = execFileSync("docker", ["exec", ADAPTER, "sh", "-c", `curl -s -H "X-Agent-Token: $AGENT_ADAPTER_TOKEN" http://127.0.0.1:8099/agent/v1/copilot/assembly/${sid}`], { encoding: "utf8" });
  const got = JSON.parse(raw);
  if (!got.cells) {
    console.log(`策略 ${sid}：底座还没装配（${raw.slice(0, 120)}）`);
    failed++;
    continue;
  }
  const want = buildArmoryTable(awards);
  const diffs = [];
  if (want.total !== got.total) diffs.push(`总格子 预期 ${want.total} 实际 ${got.total}`);
  if (want.algorithm !== got.algorithm) diffs.push(`算法 预期 ${want.algorithm} 实际 ${got.algorithm}`);
  for (const [id, n] of want.cells) if ((got.cells[String(id)] ?? 0) !== n) diffs.push(`奖品 ${id} 预期 ${n} 格 实际 ${got.cells[String(id)] ?? 0} 格`);
  const line = [...want.cells].map(([id, n]) => `${id}:${n}`).join(" ");
  if (diffs.length) {
    failed++;
    console.log(`✗ 策略 ${sid}（${want.algorithm}，总 ${want.total}）：${diffs.join("；")}`);
  } else console.log(`✓ 策略 ${sid}（${want.algorithm}，总 ${want.total}）逐格一致：${line}`);
}
process.exit(failed ? 1 : 0);
