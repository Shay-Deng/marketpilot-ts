// 预算（design.md §预算与循环检测）：执行前判断，执行那一刻才扣
export class BudgetTracker {
  private spentCost = 0;
  private calls = 0;
  readonly maxCost: number;
  readonly maxCalls: number;
  constructor(maxCost: number, maxCalls: number = Number.POSITIVE_INFINITY) {
    this.maxCost = maxCost;
    this.maxCalls = maxCalls;
  }

  canSpend(cost: number): boolean {
    return this.spentCost + cost <= this.maxCost && this.calls + 1 <= this.maxCalls;
  }

  charge(cost: number): void {
    this.spentCost += cost;
    this.calls += 1;
  }

  get spent(): number {
    return this.spentCost;
  }

  get callCount(): number {
    return this.calls;
  }

  // 用于 checkpoint 恢复
  snapshot(): { spent: number; calls: number } {
    return { spent: this.spentCost, calls: this.calls };
  }

  restore(s: { spent: number; calls: number }): void {
    this.spentCost = s.spent;
    this.calls = s.calls;
  }
}
