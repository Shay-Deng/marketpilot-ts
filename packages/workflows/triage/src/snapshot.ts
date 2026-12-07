import type { MarketingReadPort, TimeWindow } from "@marketpilot/contracts";
import { type ChainSnapshot, narrowToOrder, pickDrawOrder } from "@marketpilot/operators";

// 按底座记录给一个用户取链路快照（design §批量模式 第 2 步：每人约 8 次只读查询，不调模型）
//   和 RCA 基础取证查的是同一批读端口，但不走工具生命周期、不写证据：这里只为算分组键和核对
//   单项失败记为 null（对应阶段未检查），和 RCA 的口径一致

export interface MemberScope {
  userId: string;
  activityId: string;
  reportedAt: string;
  // 用户指明的那一次抽奖（从抽奖记录点进来）
  drawAt?: string | null;
  drawAwardId?: string | null;
}

const DAY_MS = 24 * 3600 * 1000;
const DRAW_FOCUS_MS = 2 * 60 * 1000;

// 和 RCA 抽取节点同一个时间窗口径
export function windowOf(s: MemberScope): TimeWindow {
  if (s.drawAt) {
    const t = Date.parse(s.drawAt);
    return { from: new Date(t - DRAW_FOCUS_MS).toISOString(), to: new Date(t + DRAW_FOCUS_MS).toISOString() };
  }
  const t = Date.parse(s.reportedAt);
  return { from: new Date(t - DAY_MS).toISOString(), to: new Date(t + 60_000).toISOString() };
}

const orNull = async <T>(p: Promise<T>): Promise<T | null> => {
  try {
    return await p;
  } catch {
    return null;
  }
};

export async function readChainSnapshot(port: MarketingReadPort, s: MemberScope): Promise<ChainSnapshot> {
  const q = { userId: s.userId, activityId: s.activityId, window: windowOf(s) };
  const [quota, orders, chain, tree, records, holds, tasks, ledger, assembly] = await Promise.all([
    orNull(port.getAccountQuota(q)),
    orNull(port.getRaffleOrder(q)),
    orNull(port.getChainDecision(q)),
    orNull(port.getTreeDecision(q)),
    orNull(port.getAwardRecord(q)),
    orNull(port.getAwardHold(q)),
    orNull(port.getAwardTask(q)),
    orNull(port.getRewardLedger(q)),
    orNull(port.getAssemblyStatus({ activityId: s.activityId })),
  ]);
  const focus = s.drawAt ? pickDrawOrder(orders?.orders ?? [], records?.records ?? [], s.drawAt, s.drawAwardId ?? undefined) : null;
  const decisions = tree ? (focus ? tree.decisions.filter((d) => d.orderId === focus) : tree.decisions) : null;
  const candidates = [...new Set((decisions ?? []).map((d) => d.candidateAwardId))];
  const stock = decisions === null ? null : candidates.length === 0 ? { awards: [] } : await orNull(port.getStockSnapshot({ activityId: s.activityId, awardIds: candidates }));
  const full: ChainSnapshot = {
    userId: s.userId,
    activityId: s.activityId,
    dataAsOf: quota?.dataAsOf ?? s.reportedAt,
    quota,
    orders: orders?.orders ?? null,
    chain: chain?.decisions ?? null,
    tree: decisions,
    stock: stock?.awards ?? null,
    assembly,
    awardRecords: records?.records ?? null,
    holds: holds?.holds ?? null,
    tasks: tasks?.tasks ?? null,
    ledger: ledger?.entries ?? null,
  };
  return focus ? narrowToOrder(full, focus) : full;
}
