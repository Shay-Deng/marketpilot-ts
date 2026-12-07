import { z } from "zod";

// Canal 投到 RocketMQ 的扁平消息（canal.mq.flatMessage = true；design §实时行为流水线 链路 1–2）：
// 一条消息可能带多行（Canal 按 user_id 哈希分队列时，同一批 binlog 里分到同一个队列的行合在一条消息里），值全是字符串
const FlatMessage = z.object({
  database: z.string(),
  table: z.string(),
  type: z.string(),
  isDdl: z.boolean().optional(),
  // binlog 事件时间（毫秒）
  es: z.number().optional(),
  data: z.array(z.record(z.string(), z.string().nullable())).nullable(),
});

// 一次抽奖：底座每次抽奖都写一条中奖记录（兜底奖也写），这张表就是现成的抽奖流水
export interface DrawEvent {
  orderId: string;
  userId: string;
  activityId: string;
  awardId: number;
  // 事件时间：中奖记录里的抽奖时间（毫秒），不是消费者收到消息的时间
  atMs: number;
}

export const AWARD_TABLE = /^user_award_record_\d{3}$/;

// 底座 DATETIME 是本地时间（没有时区），按底座时区解释；默认 +08:00
export function parseBaseTime(s: string, offset = "+08:00"): number {
  const t = Date.parse(`${s.trim().replace(" ", "T")}${offset}`);
  if (Number.isNaN(t)) throw new Error(`时间格式不对：${s}`);
  return t;
}

export type ParseResult = { ok: true; events: DrawEvent[] } | { ok: false; error: string };

// 解析一条消息。不是中奖记录表的 INSERT（DDL、更新发奖状态）返回空列表，照常确认；
// 格式坏的返回错误：不确认，超过最大重投次数后进死信队列
export function parseFlatMessage(body: Buffer | string, offset?: string): ParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(typeof body === "string" ? body : body.toString("utf8"));
  } catch {
    return { ok: false, error: "不是 JSON" };
  }
  const m = FlatMessage.safeParse(raw);
  if (!m.success) return { ok: false, error: `不是 Canal 扁平消息：${m.error.issues[0]?.message ?? ""}` };
  const msg = m.data;
  if (msg.isDdl || msg.type !== "INSERT" || !AWARD_TABLE.test(msg.table)) return { ok: true, events: [] };
  const events: DrawEvent[] = [];
  for (const row of msg.data ?? []) {
    const userId = row["user_id"];
    const activityId = row["activity_id"];
    const awardId = Number(row["award_id"]);
    const orderId = row["order_id"];
    const awardTime = row["award_time"];
    if (!userId || !activityId || !orderId || !awardTime || !Number.isInteger(awardId)) {
      return { ok: false, error: `中奖记录缺字段：${JSON.stringify(row).slice(0, 200)}` };
    }
    try {
      events.push({ orderId, userId, activityId, awardId, atMs: parseBaseTime(awardTime, offset) });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ok: true, events };
}
