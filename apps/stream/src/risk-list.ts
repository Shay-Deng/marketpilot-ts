import type { RiskSignalPort } from "@marketpilot/contracts";
import { type RiskEntry, riskEntryOf } from "@marketpilot/operators";

// 风险名单放在消费者本地内存（design §实时行为流水线 2）："这个中奖用户是不是风险账号"每条事件都要判断，不能每次查 Redis。
// 每 60 秒按变更序号增量拉取（新增、升降级、过期、撤销都是一条变更），内存里维护 userId → {等级, 标签, 团伙, version}
export class RiskList {
  private readonly map = new Map<string, RiskEntry>();
  private cursor = 0;
  private syncedAt = 0;
  private readonly port: RiskSignalPort;
  private readonly now: () => number;

  constructor(port: RiskSignalPort, now: () => number = Date.now) {
    this.port = port;
    this.now = now;
  }

  get size(): number {
    return this.map.size;
  }

  get seq(): number {
    return this.cursor;
  }

  get lastSyncAt(): number {
    return this.syncedAt;
  }

  // 一次内存查询；到期的条目当场判否（过期变更还没拉到时也不会误算）
  isRisk(userId: string): boolean {
    const e = this.map.get(userId);
    return e !== undefined && e.expireAtMs > this.now();
  }

  entry(userId: string): RiskEntry | undefined {
    return this.map.get(userId);
  }

  // 从游标往后拉到最新；返回这次应用的变更数
  async sync(pageSize = 500): Promise<number> {
    let applied = 0;
    for (;;) {
      const page = await this.port.listChanges(this.cursor, pageSize);
      const now = this.now();
      for (const c of page.changes) {
        const e = riskEntryOf(c, now);
        if (e) this.map.set(c.subjectValue, e);
        else if (c.subjectType === "ACCOUNT") this.map.delete(c.subjectValue);
        applied++;
      }
      this.cursor = page.nextSeq;
      if (page.changes.length === 0 || this.cursor >= page.latestSeq) break;
    }
    this.syncedAt = this.now();
    return applied;
  }
}
