import type { GroupKind } from "@marketpilot/contracts";
import type { BreakResult, ChainSnapshot } from "@marketpilot/operators";

// 分组键（design.md §批量模式 第 2 步）：断点阶段 + 被打破的不变量 + 错误码，三者一致才算同一组
//   也就是 BreakFinding 的 stage、invariantId、code；只按阶段分会把修法不同的两类问题并成一组
//   预期结果（黑名单、次数锁）同样按这三项分组；没有断点的人单独一组 NONE

export interface GroupInfo {
  key: string;
  kind: GroupKind;
  stage: string | null;
  invariantId: string | null;
  code: string | null;
  // 断点那笔订单（核对和补发用）
  orderId: string | null;
}

export const NONE_GROUP = "NONE";

export function groupOf(br: BreakResult): GroupInfo {
  if (br.kind === "NONE") return { key: NONE_GROUP, kind: "NONE", stage: null, invariantId: null, code: null, orderId: null };
  const f = br.finding;
  return { key: `${f.stage}|${f.invariantId}|${f.code}`, kind: br.kind, stage: f.stage, invariantId: f.invariantId, code: f.code, orderId: f.orderId };
}

// 补发目标：断点那笔订单 + 快照里对应的奖品（和 RCA 给补发动作绑参数是同一个口径），中奖记录必须还没发放
//   绑不上就不能补发；命令网关执行前还会再读一次底座、按幂等键去重
export function reissueTarget(br: BreakResult, snapshot: ChainSnapshot): { orderId: string; awardId: string } | null {
  if (br.kind !== "FAULT") return null;
  const orderId = br.finding.orderId;
  if (!orderId) return null;
  const task = snapshot.tasks?.find((t) => t.orderId === orderId);
  const record = snapshot.awardRecords?.find((r) => r.orderId === orderId);
  const awardId = task?.awardId ?? record?.awardId;
  if (!awardId) return null;
  // 已经发放的不再补
  if (record && record.state === "COMPLETED") return null;
  return { orderId, awardId };
}
