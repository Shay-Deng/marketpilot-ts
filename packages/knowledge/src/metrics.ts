// 召回评测指标（design.md §召回评测）：Recall@K 和 MRR，按段落的 anchor 比较（跨版本稳定）

// 期望段落里有多少比例出现在前 K 个结果里；没有期望段落时记 1
export function recallAtK(ranked: string[], expected: string[], k: number): number {
  if (!expected.length) return 1;
  const top = new Set(ranked.slice(0, k));
  return expected.filter((e) => top.has(e)).length / expected.length;
}

// 第一个命中的期望段落名次的倒数；没命中记 0
export function reciprocalRank(ranked: string[], expected: string[]): number {
  const want = new Set(expected);
  const i = ranked.findIndex((r) => want.has(r));
  return i < 0 ? 0 : 1 / (i + 1);
}
