import { parseArgs } from "node:util";
import { runMergeEval } from "./merge.js";

// 归并评测 CLI（design.md §工单分诊与归并评测集 "归并评测剧本"）
//   pnpm eval:merge [--seed 11]
// 仿真底座 F1 + 次数锁 / 黑名单 / 无断点的投诉人，超过 200 人；代表 RCA 用 Mock 模型
// 门禁：分组 100%、补发覆盖 100% 且误补 0、不归并的标签挂进 incident 0、5 分钟内突发告警、
//   排查次数 = 有断点的组数 + 无断点人数、无断点的都答复、没抽过奖的都请他指明哪一次

const { values } = parseArgs({ options: { seed: { type: "string" } } });
const started = Date.now();
const s = await runMergeEval(values.seed ? { seed: Number(values.seed) } : {});
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
console.log(`归并评测 · 投诉人 ${s.complainers}（F1 卡住 ${s.cohorts.F1} · 次数锁 ${s.cohorts.QUOTA} · 黑名单 ${s.cohorts.BLACKLIST} · 无断点 ${s.cohorts.NONE}）· 模拟 ${s.simulatedMinutes} 分钟 · 用时 ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
for (const g of s.groups) console.log(`  组 ${g.groupKey} · ${g.kind} · ${g.members} 人 · 结论 ${g.conclusion ?? "无"}`);
console.log(
  `\n分组正确率 ${pct(s.groupingAccuracy)}（门禁 100%）· 补发覆盖 ${pct(s.reissueCoverage)}（门禁 100%）· 误补 ${s.falseReissues}（门禁 0）· 不该归并的挂进来 ${s.noiseMerged}（门禁 0）`,
);
console.log(`突发告警 ${s.burstAlerted ? `第 ${s.burstLatencyMin} 分钟` : "没有"}（门禁 ≤ 5 分钟）· 模型排查 ${s.rcaRuns} 次（门禁 ${s.expectedRuns}：有断点的组各 1 次 + 无断点每人 1 次）`);
console.log(`无断点单独排查后答复 ${s.noneAnswered}/${s.cohorts.NONE} · 没抽过奖的请他指明哪一次 ${s.noDrawAsked}/${s.noDraw}`);
for (const e of s.groupingErrors) console.log(`  ✗ ${e}`);
console.log(s.passed ? "门禁：通过" : "门禁：未通过");
process.exit(s.passed ? 0 : 1);
