import pg from "pg";
import type { FakeDataset } from "./dataset.js";

// 仿真底座的数据放在 Postgres 的 fake_base schema（plan.md §3 #18）：
// gateway（注入）和 worker（读取）是两个进程，内存数据共享不了；按 datasetId 隔离，每天清理

export class PgFakeStore {
  private readonly pool: pg.Pool;

  constructor(connectionString: string | pg.Pool) {
    this.pool = typeof connectionString === "string" ? new pg.Pool({ connectionString, max: 4 }) : connectionString;
  }

  async ensureSchema(): Promise<void> {
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS fake_base;
      CREATE TABLE IF NOT EXISTS fake_base.dataset (
        dataset_id  text PRIMARY KEY,
        scenario    text NOT NULL,
        target_user text NOT NULL,
        payload     jsonb NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now()
      );
    `);
  }

  async save(ds: FakeDataset): Promise<void> {
    await this.pool.query(
      `INSERT INTO fake_base.dataset (dataset_id, scenario, target_user, payload)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (dataset_id) DO UPDATE SET payload = EXCLUDED.payload, created_at = now()`,
      [ds.datasetId, ds.scenario, ds.targetUserId, JSON.stringify(ds)],
    );
  }

  async load(datasetId: string): Promise<FakeDataset | undefined> {
    const r = await this.pool.query<{ payload: FakeDataset }>("SELECT payload FROM fake_base.dataset WHERE dataset_id = $1", [datasetId]);
    return r.rows[0]?.payload;
  }

  // 清理超过 maxAgeHours 的数据集，返回删除条数
  async cleanup(maxAgeHours = 24): Promise<number> {
    const r = await this.pool.query("DELETE FROM fake_base.dataset WHERE created_at < now() - make_interval(hours => $1)", [maxAgeHours]);
    return r.rowCount ?? 0;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
