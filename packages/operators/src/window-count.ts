// 窗口计数（design.md §计数、§识别）：给风控预留，第 1 阶段只实现并测试，不接入
// 时间统一用毫秒

// 窗口 (now - windowMs, now] 内的事件数
export function countInWindow(times: number[], now: number, windowMs: number): number {
  return times.filter((t) => t > now - windowMs && t <= now).length;
}

// 窗口内去重后的影响人数（一个用户刷 10 条只算 1 人）
export function distinctInWindow(events: { at: number; key: string }[], now: number, windowMs: number): number {
  return new Set(events.filter((e) => e.at > now - windowMs && e.at <= now).map((e) => e.key)).size;
}

// 按固定宽度分桶计数，key 为桶起点
export function bucketCounts(times: number[], bucketMs: number): Map<number, number> {
  const out = new Map<number, number>();
  for (const t of [...times].sort((a, b) => a - b)) {
    const b = Math.floor(t / bucketMs) * bucketMs;
    out.set(b, (out.get(b) ?? 0) + 1);
  }
  return out;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

// 突发判定：影响率超过基线中位数 k 倍，且绝对影响人数 ≥ N，两条同时满足
export function isBurst(p: { currentRate: number; affected: number; baselineRates: number[]; k: number; minAffected: number }): boolean {
  if (p.affected < p.minAffected) return false;
  const base = median(p.baselineRates);
  return base === 0 || p.currentRate > p.k * base;
}
