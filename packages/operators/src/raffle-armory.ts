import { RATE_SCALE } from "@marketpilot/contracts";

// 底座（大营销）装配概率查找表的算法，逐行对照 StrategyArmoryDispatch / O1Algorithm / OLogNAlgorithm
// （design.md §Agent① 确定性校验器 V6；plan-phase2.md M10）
// 校验器和成本模拟都用它算"实际概率"，所以放在纯函数算子里

// 概率范围值超过这个数就改用区间表（O(log n)）
export const O1_THRESHOLD = 10_000;

// 概率转成万分之一的整数单位（底座列是 decimal(6,4)）
export function rateUnits(rate: number): number {
  return Math.round(rate * RATE_SCALE);
}

// 有效数字个数（rate 已是 4 位小数以内的正数）
function significantDigits(s: string): number {
  return s.replace(".", "").replace(/^0+/, "").length;
}

// 底座的概率范围值：convert(BigDecimal.valueOf(min.doubleValue()))
// 它数的是 Java Double.toString 后的位数：0.03 → "0.03" → 100；1 → "1.0" → 10；
// 小于 0.001 时 Java 写成 "2.0E-4"，转回 BigDecimal 是 "0.00020"，所以 0.0002 → 100000
export function armoryRateRange(minRate: number): number {
  if (minRate === 0) return 1;
  const s = String(minRate);
  const [intPart, fracPart = ""] = s.split(".");
  const beginLength = Number(intPart) > 0 ? intPart!.length : 0;
  let endLength = Number(fracPart) > 0 ? fracPart.length : 0;
  // Java 科学计数法的尾数至少带一位小数，只有一位有效数字时多出一个 0
  if (minRate < 1e-3 && significantDigits(s) === 1) endLength += 1;
  return 10 ** (beginLength + endLength);
}

export interface ArmoryTable {
  rateRange: number;
  algorithm: "O1" | "OLOGN";
  // 每个奖品在查找表里占几格（rateRange × rate 截断）
  cells: Map<number, number>;
  // 抽奖时随机数的取值个数：底座存的是表的大小，不是 rateRange
  total: number;
  // 每个奖品实际能被抽到的格子数
  hits: Map<number, number>;
  // 抽不到任何奖品的格子数（区间表从 1 开始编号、随机数从 0 开始，0 落空）
  miss: number;
}

// 按底座的方式装配一张表；awards 的顺序就是底座读出的奖品顺序
export function buildArmoryTable(awards: ReadonlyArray<{ awardId: number; rate: number }>): ArmoryTable {
  const minRate = awards.reduce((m, a) => Math.min(m, a.rate), Infinity);
  const rateRange = armoryRateRange(awards.length === 0 ? 0 : minRate);
  const algorithm = rateRange <= O1_THRESHOLD ? "O1" : "OLOGN";
  const cells = new Map<number, number>();
  let total = 0;
  for (const a of awards) {
    // BigDecimal(rateRange).multiply(awardRate).intValue()：整数运算，避免浮点误差
    const c = Math.floor((rateRange * rateUnits(a.rate)) / RATE_SCALE);
    cells.set(a.awardId, (cells.get(a.awardId) ?? 0) + c);
    total += c;
  }
  const hits = new Map(cells);
  let miss = 0;
  if (algorithm === "OLOGN" && total > 0) {
    // 区间是 [1, total]，随机数是 [0, total)：0 落空，最后一格抽不到
    miss = 1;
    const last = [...awards].reverse().find((a) => (cells.get(a.awardId) ?? 0) > 0)!;
    hits.set(last.awardId, hits.get(last.awardId)! - 1);
  }
  return { rateRange, algorithm, cells, total, hits, miss };
}

// 每个奖品被抽到的实际概率
export function tableRates(t: ArmoryTable): Map<number, number> {
  return new Map([...t.hits].map(([id, h]) => [id, t.total === 0 ? 0 : h / t.total]));
}

// 按随机数取奖品；null 表示落空
export function drawFromTable(t: ArmoryTable, order: readonly number[], rng: () => number): number | null {
  const r = Math.floor(rng() * t.total);
  if (t.algorithm === "OLOGN") {
    // 区间表：第 i 个奖品占 [from, to]，from 从 1 开始
    let to = 0;
    for (const id of order) {
      const from = to + 1;
      to += t.cells.get(id) ?? 0;
      if (r >= from && r <= to) return id;
    }
    return null;
  }
  // 查找表打乱后每个奖品占的格子数不变，按累计格子数取等价
  let acc = 0;
  for (const id of order) {
    acc += t.cells.get(id) ?? 0;
    if (r < acc) return id;
  }
  return null;
}
