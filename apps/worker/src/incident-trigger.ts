import { IncidentEvent, OPINION_LABEL_NAMES } from "@marketpilot/contracts";
import { INCIDENT_GROUP, INCIDENT_STREAM, opKeys } from "@marketpilot/opinion";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { RunRepo } from "./db/runs.js";
import type { RunQueue } from "./queue.js";

// 舆情 → RCA 的触发（design §Agent 间协作：单向；§不重复触发）
//   RCA 消费端用 SET incidentKey NX EX 7200 抢占，抢到的才建排查 run；同一事件后续投诉只追加样本，不新建 run
//   每个 incident 最多两次：开始一次（seq 1），影响人数翻倍复查一次（seq 2）
//   run 以失败结束时删掉抢占 key，下一次触发可以重建（releaseIncidentClaim）
//   幂等键 incident-<key>-<seq> 在数据库层再兜一次底

const CLAIM_TTL_S = 7200;

export interface TriggerDeps {
  redis: Redis;
  runs: Pick<RunRepo, "create" | "markEnqueued">;
  queue: Pick<RunQueue, "enqueue">;
  pool: pg.Pool;
  owner: string;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export async function ensureIncidentGroup(r: Redis): Promise<void> {
  try {
    await r.xgroup("CREATE", INCIDENT_STREAM, INCIDENT_GROUP, "0", "MKSTREAM");
  } catch (err) {
    if (!String(err).includes("BUSYGROUP")) throw err;
  }
}

// 返回新建的 runId；已经触发过返回 null
export async function handleIncidentEvent(d: TriggerDeps, ev: IncidentEvent): Promise<string | null> {
  const claim = opKeys.rcaClaim(ev.incidentKey, ev.seq);
  if ((await d.redis.set(claim, `pending:${d.owner}`, "EX", CLAIM_TTL_S, "NX")) !== "OK") return null;
  try {
    const name = OPINION_LABEL_NAMES[ev.label];
    const ticketText = `舆情突发${ev.seq === 2 ? "（影响人数翻倍，复查）" : ""}：活动 ${ev.activityId}「${name}」已有 ${ev.affected} 人投诉。代表用户 ${ev.sampleUserId} 反馈：${ev.sampleText}`.slice(0, 2000);
    const { run, deduplicated } = await d.runs.create(
      {
        agent: "rca",
        idempotencyKey: `incident-${ev.incidentKey}-${ev.seq}`,
        input: { ticketText, userId: ev.sampleUserId, activityId: ev.activityId, reportedAt: ev.sampleAt, incidentKey: ev.incidentKey },
      },
      { createdBy: `incident:${ev.incidentKey}` },
    );
    if (!deduplicated) {
      await d.queue.enqueue(run.runId);
      await d.runs.markEnqueued(run.runId);
    }
    await d.redis.set(claim, run.runId, "EX", CLAIM_TTL_S, "XX");
    await d.pool.query("INSERT INTO opinion_incident_run (incident_key, seq, run_id) VALUES ($1, $2, $3) ON CONFLICT (incident_key, seq) DO UPDATE SET run_id = EXCLUDED.run_id, at = now()", [
      ev.incidentKey,
      ev.seq,
      run.runId,
    ]);
    d.log("舆情突发触发 RCA", { incidentKey: ev.incidentKey, seq: ev.seq, runId: run.runId, deduplicated });
    return run.runId;
  } catch (err) {
    // 没建成：放掉抢占，消息不确认，等重投
    await d.redis.del(claim);
    throw err;
  }
}

// run 以失败结束：放掉这个 run 占着的抢占 key（只放自己的）
export async function releaseIncidentClaim(r: Redis, runId: string, incidentKey: string | undefined): Promise<void> {
  if (!incidentKey) return;
  for (const seq of [1, 2]) {
    const k = opKeys.rcaClaim(incidentKey, seq);
    if ((await r.get(k)) === runId) await r.del(k);
  }
}

type Entries = [string, string[]][];

export async function incidentTriggerLoop(d: TriggerDeps & { conn: Redis; stopped: () => boolean }): Promise<void> {
  await ensureIncidentGroup(d.redis);
  let lastClaim = 0;
  while (!d.stopped()) {
    try {
      let entries: Entries = [];
      if (Date.now() - lastClaim > 30_000) {
        lastClaim = Date.now();
        const c = (await d.conn.xautoclaim(INCIDENT_STREAM, INCIDENT_GROUP, d.owner, 60_000, "0-0", "COUNT", 10)) as [string, Entries];
        entries = c[1] ?? [];
      }
      if (!entries.length) {
        const res = (await d.conn.xreadgroup("GROUP", INCIDENT_GROUP, d.owner, "COUNT", 10, "BLOCK", 2000, "STREAMS", INCIDENT_STREAM, ">")) as [string, Entries][] | null;
        entries = res?.[0]?.[1] ?? [];
      }
      for (const [id, fields] of entries) {
        let ev: IncidentEvent | null = null;
        try {
          ev = IncidentEvent.parse(JSON.parse(fields[fields.indexOf("data") + 1] ?? ""));
        } catch {
          d.log("舆情触发事件不合契约，丢弃", { id });
        }
        if (ev) {
          try {
            await handleIncidentEvent(d, ev);
          } catch (err) {
            d.log("舆情触发 RCA 失败，等重投", { id, err: String(err) });
            continue;
          }
        }
        await d.conn.xack(INCIDENT_STREAM, INCIDENT_GROUP, id);
      }
    } catch (err) {
      if (d.stopped()) break;
      d.log("读舆情触发事件失败", { err: String(err) });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
