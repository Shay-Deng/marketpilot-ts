// 仿真 CLI（plan.md M4）
// pnpm sim gen --scenario F1 --users 200 --seed 42 [--distractor] [--save] [--full]
// 默认只打印 { datasetId, targetUserId, activityId, expected }；--full 打印整份数据集；
// --save 写进 Postgres 的 fake_base schema（需要 DATABASE_URL）
import { parseArgs } from "node:util";
import { SCENARIO_IDS, type ScenarioId } from "./dataset.js";
import { generateDataset } from "./generate.js";

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      scenario: { type: "string", default: "F1" },
      users: { type: "string", default: "200" },
      seed: { type: "string", default: "42" },
      distractor: { type: "boolean", default: false },
      save: { type: "boolean", default: false },
      full: { type: "boolean", default: false },
    },
  });
  if (positionals[0] !== "gen") {
    console.error("用法：pnpm sim gen --scenario F1 --users 200 --seed 42 [--distractor] [--save] [--full]");
    process.exit(2);
  }
  const scenario = values.scenario as ScenarioId;
  if (!SCENARIO_IDS.includes(scenario)) {
    console.error(`未知场景 ${scenario}，可选：${SCENARIO_IDS.join(", ")}`);
    process.exit(2);
  }
  const ds = generateDataset({ scenario, seed: Number(values.seed), users: Number(values.users), distractor: values.distractor });

  if (values.save) {
    // 动态引入，避免不存库时也要加载 pg
    const { PgFakeStore } = await import("./pg-store.js");
    const url = process.env["DATABASE_URL"];
    if (!url) throw new Error("--save 需要 DATABASE_URL");
    const store = new PgFakeStore(url);
    await store.ensureSchema();
    await store.save(ds);
    await store.close();
  }

  const out = values.full
    ? ds
    : { datasetId: ds.datasetId, targetUserId: ds.targetUserId, activityId: ds.activity.activityId, ticketText: ds.ticketText, expected: ds.expected };
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
