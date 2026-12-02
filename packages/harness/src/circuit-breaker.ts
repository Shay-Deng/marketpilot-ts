// 熔断器（design.md §工具调用生命周期 6）：每个工具独立一个
// CLOSED：正常；连续失败达到阈值 → OPEN：直接拒绝；冷却后 → HALF_OPEN：放一次试探

export type BreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

export class CircuitBreaker {
  private state: BreakerState = "CLOSED";
  private failures = 0;
  private openedAt = 0;

  readonly failureThreshold: number;
  readonly cooldownMs: number;
  private readonly now: () => number;
  constructor(failureThreshold = 5, cooldownMs = 30_000, now: () => number = Date.now) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
  }

  // 是否允许这次调用
  allow(): boolean {
    if (this.state === "OPEN") {
      if (this.now() - this.openedAt < this.cooldownMs) return false;
      this.state = "HALF_OPEN";
    }
    return true;
  }

  onSuccess(): void {
    this.failures = 0;
    this.state = "CLOSED";
  }

  onFailure(): void {
    this.failures += 1;
    if (this.state === "HALF_OPEN" || this.failures >= this.failureThreshold) {
      this.state = "OPEN";
      this.openedAt = this.now();
    }
  }

  get current(): BreakerState {
    return this.state;
  }
}

export class BreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly factory: () => CircuitBreaker;
  constructor(factory: () => CircuitBreaker = () => new CircuitBreaker()) {
    this.factory = factory;
  }

  for(tool: string): CircuitBreaker {
    let b = this.breakers.get(tool);
    if (!b) {
      b = this.factory();
      this.breakers.set(tool, b);
    }
    return b;
  }
}
