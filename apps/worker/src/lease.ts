import type { Lease, RunRepo } from "./db/runs.js";

// 租约（design.md §断点恢复；plan.md M5）：抢到租约才能跑；每 10 秒续租；续租 0 行就立即停止

export interface LeaseOptions {
  leaseMs: number;
  renewEveryMs: number;
}

export const DEFAULT_LEASE: LeaseOptions = { leaseMs: 30_000, renewEveryMs: 10_000 };

export class LeaseKeeper {
  readonly lease: Lease;
  // 租约丢失时 abort：图的执行会在下一个检查点停下
  readonly lost = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private readonly repo: RunRepo;
  private readonly opts: LeaseOptions;

  private constructor(repo: RunRepo, lease: Lease, opts: LeaseOptions) {
    this.repo = repo;
    this.lease = lease;
    this.opts = opts;
  }

  static async acquire(repo: RunRepo, runId: string, owner: string, opts: LeaseOptions = DEFAULT_LEASE): Promise<LeaseKeeper | null> {
    const lease = await repo.acquireLease(runId, owner, opts.leaseMs);
    if (!lease) return null;
    const k = new LeaseKeeper(repo, lease, opts);
    k.start();
    return k;
  }

  private start(): void {
    this.timer = setInterval(() => {
      this.repo
        .renewLease(this.lease, this.opts.leaseMs)
        .then((ok) => {
          if (!ok) this.stop(new Error("租约已被接管"));
        })
        .catch((err) => {
          // 连不上数据库也当作丢失：宁可停下让别人接手，也不能在没有租约的情况下继续写
          this.stop(err instanceof Error ? err : new Error(String(err)));
        });
    }, this.opts.renewEveryMs);
    this.timer.unref();
  }

  stop(reason?: Error): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (reason && !this.lost.signal.aborted) this.lost.abort(reason);
  }
}
