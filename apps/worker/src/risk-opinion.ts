import type { RiskOpinionPort } from "@marketpilot/contracts";
import type pg from "pg";

// 研判读的舆情样本（plan-phase2.md M16；design §研判看群体证据：同时段舆情有攻略外传）：
// 查本库的 opinion_text（M15 快路径写入），人工复核过的以复核标签为准；原文是不可信内容，只给几条、截断
export function opinionSamplePort(pool: pg.Pool): RiskOpinionPort {
  return {
    async samples(activityId, label, from, to) {
      const r = await pool.query<{ texts: string; users: string }>(
        `SELECT count(*) AS texts, count(DISTINCT user_id) AS users FROM opinion_text
          WHERE activity_id = $1 AND coalesce(reviewed_label, label) = $2 AND at >= $3 AND at < $4`,
        [activityId, label, from, to],
      );
      const ex = await pool.query<{ text: string }>(
        `SELECT text FROM opinion_text WHERE activity_id = $1 AND coalesce(reviewed_label, label) = $2 AND at >= $3 AND at < $4 ORDER BY at DESC LIMIT 5`,
        [activityId, label, from, to],
      );
      return { texts: Number(r.rows[0]?.texts ?? 0), users: Number(r.rows[0]?.users ?? 0), examples: ex.rows.map((x) => x.text.slice(0, 80)) };
    },
  };
}
