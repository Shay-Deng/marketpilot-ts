// 循环检测（design.md §预算与循环检测，米哈游二面原题的实现）
// 哈希表计数 + 滑动窗口，每步 O(1)：最近 K 次调用里同一调用出现 M 次就判定循环。
// 第一次触发返回 WARN（给模型"你在重复"的提示，这次不执行），第二次触发返回 STOP（终止 run）。

export type LoopVerdict = "OK" | "WARN" | "STOP";

export class LoopDetector {
  private readonly window: string[] = [];
  private head = 0;
  private readonly count = new Map<string, number>();
  private triggers = 0;

  readonly K: number;
  readonly M: number;
  constructor(K: number, M: number) {
    this.K = K;
    this.M = M;
    if (K < 1 || M < 2) throw new Error("LoopDetector 需要 K ≥ 1、M ≥ 2");
  }

  // key = 工具名 + "#" + 参数稳定哈希；只看工具名会误杀正常的分页查询
  check(key: string): LoopVerdict {
    this.window.push(key);
    this.count.set(key, (this.count.get(key) ?? 0) + 1);
    if (this.window.length - this.head > this.K) {
      const old = this.window[this.head++]!;
      const n = this.count.get(old)! - 1;
      if (n === 0) this.count.delete(old);
      else this.count.set(old, n);
    }
    // 定期压缩数组，避免 head 之前的元素越积越多
    if (this.head > 1024 && this.head * 2 > this.window.length) {
      this.window.splice(0, this.head);
      this.head = 0;
    }
    if (this.count.get(key)! >= this.M) {
      this.triggers += 1;
      // 触发后把这个 key 移出计数，避免下一次同样的调用立刻再触发
      this.forget(key);
      return this.triggers >= 2 ? "STOP" : "WARN";
    }
    return "OK";
  }

  get triggerCount(): number {
    return this.triggers;
  }

  private forget(key: string): void {
    const kept = this.window.slice(this.head).filter((k) => k !== key);
    this.window.length = 0;
    this.window.push(...kept);
    this.head = 0;
    this.count.delete(key);
  }
}
