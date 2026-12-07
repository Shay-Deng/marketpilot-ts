// RRF 融合（design.md §检索链路 4）：只按名次融合，两路分数不在同一量纲，不调权重
export const RRF_K = 60;

export interface Fused {
  id: string;
  score: number;
  // 各路里的名次（从 1 开始）
  ranks: Record<string, number>;
}

export function rrf(lists: Record<string, string[]>, k = RRF_K): Fused[] {
  const byId = new Map<string, Fused & { first: number }>();
  let order = 0;
  for (const [name, ids] of Object.entries(lists)) {
    const seen = new Set<string>();
    ids.forEach((id, i) => {
      if (seen.has(id)) return;
      seen.add(id);
      const cur = byId.get(id) ?? { id, score: 0, ranks: {}, first: order++ };
      cur.score += 1 / (k + i + 1);
      cur.ranks[name] = i + 1;
      byId.set(id, cur);
    });
  }
  return [...byId.values()]
    .sort((a, b) => b.score - a.score || a.first - b.first)
    .map(({ id, score, ranks }) => ({ id, score, ranks }));
}
