import type { ActivityConfigResult, AwardStock, OpsEvent } from "@marketpilot/contracts";
import type { FakeDataset, ScenarioAnswer, ScenarioId } from "./dataset.js";
import { Rng } from "./rng.js";

// 行为模拟器 + 故障注入器（design.md §五个仿真组件、§RCA 故障注入集；plan.md M4）
// 做法：先生成所有用户的抽奖意图，按时间顺序逐笔"执行"大营销的抽奖链路（扣次数 → 下单 →
// 责任链 → 规则树 → 扣库存 → 中奖记录 → 发奖任务 → 入账），故障以"某时刻改变系统状态"的方式注入，
// 所以故障同样影响背景用户，同时段同阶段的统计自然有分母。

export interface GenerateOptions {
  scenario: ScenarioId;
  seed: number;
  users?: number;
  distractor?: boolean;
  // 归并评测（design.md §工单分诊与归并评测集）：额外把这么多用户加进黑名单，混入"黑名单接管"的投诉人。
  //   用单独的随机数挑人，不影响主流程的随机序列：不传时生成的数据和原来逐字节一致
  blacklistExtra?: number;
}

const DAY = "2026-11-20";
const ACTIVITY_ID = "a1001";
const STRATEGY_ID = "s1001";
const DATA_AS_OF = `${DAY}T10:40:00.000Z`;
// 目标用户的抽奖时刻：所有故障都在它之前注入
const TARGET_AT = "10:00:00";
const LAST_DRAW = "10:35:00";
// 奖品 103 要抽满 3 次才解锁（次数锁）
const LOCK_THRESHOLD = 3;
// 高价值奖品先复核 2 小时再放行
const HOLD_REVIEW_MS = 2 * 3600_000;

const AWARDS = [
  { awardId: "101", name: "随机积分（兜底）", highValue: false, isFallback: true, amount: 1, stock: 0, weight: 0 },
  { awardId: "102", name: "50 积分", highValue: false, isFallback: false, amount: 50, stock: 5000, weight: 600 },
  { awardId: "103", name: "100 积分", highValue: false, isFallback: false, amount: 100, stock: 2000, weight: 200 },
  { awardId: "104", name: "满 100 减 20 券", highValue: false, isFallback: false, amount: 20, stock: 3000, weight: 199 },
  { awardId: "105", name: "iPhone", highValue: true, isFallback: false, amount: 6999, stock: 5, weight: 1 },
] as const;

// 每个场景里目标用户被抽中的候选奖品
const TARGET_CANDIDATE: Record<ScenarioId, string> = {
  F1: "102",
  F2: "102",
  F3: "103",
  F4: "102",
  F5: "102",
  F6: "102",
  F7: "102",
  F8: "105",
};

export const ANSWERS: Record<ScenarioId, ScenarioAnswer> = {
  F1: { verdict: "ROOT_CAUSE_FOUND", stage: "S7", code: "AWARD_TASK_STUCK", keyEvidence: ["BREAK", "STAGE_STATS", "CHANGE"] },
  F2: { verdict: "ROOT_CAUSE_FOUND", stage: "S5", code: "STOCK_MISMATCH", keyEvidence: ["BREAK", "STAGE_STATS", "CHANGE"] },
  F3: { verdict: "NO_ISSUE", stage: null, code: "QUOTA_LOCK_FALLBACK", keyEvidence: ["EXPECTED_OUTCOME"] },
  F4: { verdict: "ROOT_CAUSE_FOUND", stage: "S4", code: "TREE_MISWIRED", keyEvidence: ["BREAK", "CONFIG_DEFECT", "CHANGE"] },
  F5: { verdict: "ROOT_CAUSE_FOUND", stage: "S5", code: "ASSEMBLY_MISSING", keyEvidence: ["BREAK", "STAGE_STATS", "CHANGE"] },
  F6: { verdict: "NO_ISSUE", stage: null, code: "BLACKLIST_TAKEOVER", keyEvidence: ["EXPECTED_OUTCOME"] },
  F7: { verdict: "NO_ISSUE", stage: null, code: "RISK_LIST_TAKEOVER", keyEvidence: ["EXPECTED_OUTCOME"] },
  F8: { verdict: "NO_ISSUE", stage: null, code: "AWARD_ON_HOLD", keyEvidence: ["EXPECTED_OUTCOME"] },
};

export const SCENARIO_TITLES: Record<ScenarioId, string> = {
  F1: "停掉发奖消费者，任务卡在创建态",
  F2: "手工改小 Redis 库存",
  F3: "次数锁未解锁，走了兜底",
  F4: "规则树连线配错：库存扣减成功连到兜底",
  F5: "活动未装配就开放，库存按售罄处理",
  F6: "用户在黑名单",
  F7: "用户在活动风险名单",
  F8: "高价值奖品在待发放表里等复核",
};

const iso = (hhmmss: string) => `${DAY}T${hhmmss}.000Z`;
const addMs = (t: string, ms: number) => new Date(Date.parse(t) + ms).toISOString();
const toSec = (hhmmss: string) => {
  const [h, m, s] = hhmmss.split(":").map(Number);
  return h! * 3600 + m! * 60 + s!;
};
const fromSec = (sec: number) =>
  [Math.floor(sec / 3600), Math.floor((sec % 3600) / 60), sec % 60].map((n) => String(n).padStart(2, "0")).join(":");

export function datasetIdFor(o: GenerateOptions): string {
  return `ds_${o.scenario}_s${o.seed}_u${o.users ?? 200}${o.distractor ? "_d" : ""}${o.blacklistExtra ? `_b${o.blacklistExtra}` : ""}`;
}

export function generateDataset(o: GenerateOptions): FakeDataset {
  const rng = new Rng(o.seed * 1000 + Number(o.scenario.slice(1)));
  const userCount = Math.max(10, o.users ?? 200);
  const users = Array.from({ length: userCount }, (_, i) => `u${String(i + 1).padStart(4, "0")}`);
  const target = rng.pick(users);
  const sc = o.scenario;

  // ---------- 活动与系统初始状态 ----------
  const assembled = sc !== "F5";
  const openAt = sc === "F5" ? "09:30:00" : "09:01:00";
  const opsEvents: OpsEvent[] = [];
  const changes: ActivityConfigResult["changes"] = [];
  let evSeq = 0;
  const ops = (at: string, type: OpsEvent["type"], target: string, detail: string) =>
    opsEvents.push({ eventId: `e${++evSeq}`, at, type, target, detail });
  if (assembled) ops(iso("09:00:00"), "ACTIVITY_ASSEMBLED", ACTIVITY_ID, `策略 ${STRATEGY_ID} 装配完成，库存已预热到 Redis`);
  ops(iso(openAt), "ACTIVITY_OPENED", ACTIVITY_ID, "活动开放抽奖");

  // Redis 和数据库的库存、扣减流水
  const stock = new Map<string, { redis: number | null; logs: number; lastDeductAt: string | null; slotLocks: AwardStock["slotLocks"] }>(
    AWARDS.filter((a) => !a.isFallback).map((a) => [
      a.awardId,
      { redis: assembled ? a.stock : null, logs: 0, lastDeductAt: null, slotLocks: [] },
    ]),
  );

  // 按时刻生效的故障：消费者下线、Redis 被改、规则树连线被改
  const injections: { at: string; apply: () => void }[] = [];
  let consumerOnline = true;
  let miswired = false;
  if (sc === "F1") {
    injections.push({
      at: iso("09:58:00"),
      apply: () => {
        consumerOnline = false;
        ops(iso("09:58:00"), "CONSUMER_OFFLINE", "award-send-consumer", "发奖 MQ 消费者组全部实例下线（实例 OOM 后未被拉起）");
      },
    });
  }
  if (sc === "F2") {
    injections.push({
      at: iso("09:55:00"),
      apply: () => {
        stock.get("102")!.redis = 0;
        ops(iso("09:55:00"), "REDIS_STOCK_MANUAL_EDIT", "award:102", "运维手工执行 SET 将奖品 102 的 Redis 库存改为 0");
      },
    });
  }
  if (sc === "F4") {
    injections.push({
      at: iso("09:50:00"),
      apply: () => {
        miswired = true;
        ops(iso("09:50:00"), "CONFIG_CHANGE", STRATEGY_ID, "规则树配置发布：调整库存节点连线");
        changes.push({ changeId: "c1", at: iso("09:50:00"), summary: "调整规则树：库存节点扣减成功后的连线改为兜底节点" });
      },
    });
  }

  // ---------- 名单 ----------
  const blacklist = sc === "F6" ? [target] : [];
  if (o.blacklistExtra) {
    const pickRng = new Rng(o.seed * 7919 + 17);
    const pool = users.filter((u) => u !== target);
    while (blacklist.length < Math.min(o.blacklistExtra, pool.length) + (sc === "F6" ? 1 : 0)) {
      const u = pickRng.pick(pool);
      if (!blacklist.includes(u)) blacklist.push(u);
    }
  }
  const riskList: FakeDataset["riskList"] =
    sc === "F7" ? [{ userId: target, level: "HIGH", listedAt: iso("08:30:00"), reason: "与已知团伙共用设备 3 台" }] : [];

  // ---------- 抽奖意图 ----------
  type Intent = { userId: string; at: string; candidate?: string };
  const intents: Intent[] = [];
  const startSec = toSec(openAt) + 60;
  for (const u of users) {
    if (u === target) continue;
    const n = rng.int(1, 3);
    for (let i = 0; i < n; i++) intents.push({ userId: u, at: iso(fromSec(rng.int(startSec, toSec(LAST_DRAW)))) });
  }
  intents.push({ userId: target, at: iso(TARGET_AT), candidate: TARGET_CANDIDATE[sc] });
  intents.sort((a, b) => a.at.localeCompare(b.at) || a.userId.localeCompare(b.userId));

  // ---------- 逐笔执行抽奖链路 ----------
  const ds: Omit<FakeDataset, "expected"> = {
    datasetId: datasetIdFor(o),
    scenario: sc,
    seed: o.seed,
    distractor: !!o.distractor,
    dataAsOf: DATA_AS_OF,
    targetUserId: target,
    ticketText: `用户 ${target} 反馈：今天上午 10 点在活动 ${ACTIVITY_ID} 抽中了奖品，到现在还没到账，请帮忙查一下。`,
    window: { from: `${DAY}T00:00:00.000Z`, to: "2026-11-21T00:00:00.000Z" },
    activity: {
      activityId: ACTIVITY_ID,
      strategyId: STRATEGY_ID,
      state: "OPEN",
      openAt: iso(openAt),
      lockThreshold: LOCK_THRESHOLD,
      ruleTree: {
        root: "lock",
        nodes: [
          { id: "lock", type: "RULE_LOCK" },
          { id: "stock", type: "RULE_STOCK" },
          { id: "luck", type: "RULE_LUCK_AWARD" },
        ],
        edges: [
          { from: "lock", to: "stock", when: "ALLOW" },
          { from: "lock", to: "luck", when: "TAKE_OVER" },
          { from: "stock", to: "luck", when: "ALLOW" },
          // F4 注入后多出的错误连线：库存扣减成功（TAKE_OVER）也连到兜底
          ...(sc === "F4" ? [{ from: "stock", to: "luck", when: "TAKE_OVER" as const }] : []),
        ],
      },
      awards: AWARDS.map(({ awardId, name, highValue, isFallback }) => ({ awardId, name, highValue, isFallback })),
      changes,
    },
    assembly: { assembled, assembledAt: assembled ? iso("09:00:00") : null },
    users,
    quota: {},
    deductions: [],
    orders: [],
    chain: [],
    tree: [],
    stock: [],
    awardRecords: [],
    holds: [],
    tasks: [],
    ledger: [],
    riskList,
    blacklist,
    opsEvents,
  };

  const drawCount = new Map<string, number>();
  let seq = 0;
  let inj = 0;
  for (const it of intents) {
    // 到点生效的故障
    while (inj < injections.length && injections[inj]!.at <= it.at) injections[inj++]!.apply();

    const u = it.userId;
    const n = (drawCount.get(u) ?? 0) + 1;
    drawCount.set(u, n);
    const q = (ds.quota[u] ??= { totalRemaining: 30, monthRemaining: 30, dayRemaining: 3, dayLimit: 3 });
    if (q.dayRemaining === 0) continue;
    q.dayRemaining -= 1;
    q.monthRemaining -= 1;
    q.totalRemaining -= 1;

    seq += 1;
    const orderId = `o${String(seq).padStart(5, "0")}`;
    const t = it.at;
    // S1 扣次数
    ds.deductions.push({ userId: u, deductId: `d${seq}`, at: t, orderId, dayRemainingAfter: q.dayRemaining });
    // S2 下单
    ds.orders.push({ userId: u, orderId, at: addMs(t, 1000), state: "USED", strategyId: STRATEGY_ID });

    // S3 责任链
    const listedNode = blacklist.includes(u) ? "BLACKLIST" : riskList.some((r) => r.userId === u) ? "RISK_LIST" : null;
    let finalAward: string;
    if (listedNode) {
      ds.chain.push({ userId: u, orderId, at: addMs(t, 2000), node: listedNode, takeover: true, awardId: "101" });
      finalAward = "101";
    } else {
      ds.chain.push({ userId: u, orderId, at: addMs(t, 2000), node: "WEIGHT", takeover: false, awardId: null });

      // S4 规则树 + S5 库存
      const candidate =
        it.candidate ?? rng.weighted(AWARDS.filter((a) => !a.isFallback).map((a) => ({ value: a.awardId, weight: a.weight })));
      const at4 = addMs(t, 3000);
      const s = stock.get(candidate)!;
      const base = { userId: u, orderId, at: at4, candidateAwardId: candidate };
      if (candidate === "103" && n < LOCK_THRESHOLD) {
        ds.tree.push({ ...base, path: ["lock", "luck"], outcome: "FALLBACK", fallbackReason: "QUOTA_LOCK", stockDeducted: false, awardId: "101" });
        finalAward = "101";
      } else if (s.redis === null || s.redis <= 0) {
        ds.tree.push({ ...base, path: ["lock", "stock", "luck"], outcome: "FALLBACK", fallbackReason: "STOCK_EMPTY", stockDeducted: false, awardId: "101" });
        finalAward = "101";
      } else {
        s.redis -= 1;
        s.logs += 1;
        s.lastDeductAt = at4;
        s.slotLocks.push({ slotKey: `${candidate}_${s.redis}`, at: at4, orderId });
        if (miswired) {
          ds.tree.push({ ...base, path: ["lock", "stock", "luck"], outcome: "FALLBACK", fallbackReason: null, stockDeducted: true, awardId: "101" });
          finalAward = "101";
        } else {
          ds.tree.push({ ...base, path: ["lock", "stock"], outcome: "AWARD", fallbackReason: null, stockDeducted: true, awardId: candidate });
          finalAward = candidate;
        }
      }
    }

    // S6 中奖记录；高价值奖品先进待发放表复核
    const award = AWARDS.find((a) => a.awardId === finalAward)!;
    const at6 = addMs(t, 4000);
    if (award.highValue) {
      ds.awardRecords.push({ userId: u, orderId, awardId: finalAward, at: at6, state: "CREATE", isFallback: false });
      ds.holds.push({ userId: u, orderId, awardId: finalAward, status: "REVIEW", createdAt: at6, releaseAt: addMs(at6, HOLD_REVIEW_MS) });
      continue;
    }
    // S7 发奖任务；S8 入账
    const at7 = addMs(t, 5000);
    if (consumerOnline) {
      const done = addMs(t, 7000);
      ds.awardRecords.push({ userId: u, orderId, awardId: finalAward, at: at6, state: "COMPLETED", isFallback: award.isFallback });
      ds.tasks.push({ userId: u, taskId: `t${seq}`, orderId, awardId: finalAward, createdAt: at7, updatedAt: done, state: "COMPLETED", retryCount: 0 });
      ds.ledger.push({ userId: u, ledgerId: `l${seq}`, orderId, awardId: finalAward, at: done, amount: award.amount });
    } else {
      ds.awardRecords.push({ userId: u, orderId, awardId: finalAward, at: at6, state: "CREATE", isFallback: award.isFallback });
      ds.tasks.push({ userId: u, taskId: `t${seq}`, orderId, awardId: finalAward, createdAt: at7, updatedAt: at7, state: "CREATE", retryCount: 0 });
    }
  }
  // 时间早于所有抽奖的故障也要生效（例如注入时刻晚于最后一笔抽奖时不会发生，这里兜底）
  while (inj < injections.length) injections[inj++]!.apply();

  // 干扰版：注入和本单无关的异常（别的奖品上的残留库存位锁、断点之后的运维事件和配置变更、投诉用户抽完之后的全局库存不平）
  if (o.distractor) {
    const s104 = stock.get("104")!;
    s104.slotLocks.push({ slotKey: "104_orphan", at: iso("10:20:00"), orderId: null });
    ops(iso("10:20:00"), "REDIS_STOCK_MANUAL_EDIT", "award:104", "运维手工清理奖品 104 的库存位锁（未清理干净）");
    ops(iso("10:30:00"), "CONFIG_CHANGE", STRATEGY_ID, "调整活动页文案");
    changes.push({ changeId: "c9", at: iso("10:30:00"), summary: "调整活动页文案" });
    // 同时存在的另一个故障：投诉用户抽完之后，有人手工把它抽中的奖品的 Redis 库存改成了 0（全局对账不平），
    // 但用户这次扣库存是成功的，这个异常和本单无关，不能盖住用户自己的断点
    const mine = ds.tree.find((d) => d.userId === target && d.stockDeducted);
    if (mine) {
      stock.get(mine.candidateAwardId)!.redis = 0;
      ops(iso("10:25:00"), "REDIS_STOCK_MANUAL_EDIT", `award:${mine.candidateAwardId}`, `运维手工执行 SET 将奖品 ${mine.candidateAwardId} 的 Redis 库存改为 0`);
    }
  }

  // 库存快照：数据库在写回窗口之外已经追平扣减流水
  ds.stock = AWARDS.filter((a) => !a.isFallback).map((a) => {
    const s = stock.get(a.awardId)!;
    return {
      awardId: a.awardId,
      initialStock: a.stock,
      redisRemaining: s.redis,
      dbRemaining: a.stock - s.logs,
      deductLogCount: s.logs,
      lastDeductAt: s.lastDeductAt,
      slotLocks: s.slotLocks,
    };
  });
  opsEvents.sort((a, b) => a.at.localeCompare(b.at));

  return { ...ds, expected: ANSWERS[sc] };
}
