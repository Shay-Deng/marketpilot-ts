import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import type pg from "pg";
import type { Lease } from "./db/runs.js";

// fence 校验和 checkpoint 写入放在同一个事务里（plan.md §3 #3）
// PostgresSaver 的 put()/putWrites() 用 pool.query 或 pool.connect + BEGIN 写库，没有钩子可注入校验，
// 所以给它一个 FencedPool：只用 pg 的公开接口，把每次写包进 "BEGIN → 校验 fence（FOR SHARE）→ 原 SQL → COMMIT"。
// 接管方 UPDATE fence = fence + 1 时要等旧 worker 的 FOR SHARE 锁释放，两者天然串行。

export class FencedError extends Error {
  constructor(lease: Lease) {
    super(`fence 已失效：run ${lease.runId} 的 fence ${lease.fence}（${lease.owner}）已被接管`);
    this.name = "FencedError";
  }
}

const CHECK_SQL = "SELECT 1 FROM agent_run WHERE run_id = $1 AND fence = $2 AND lease_owner = $3 FOR SHARE";

export class FencedPool {
  private readonly pool: pg.Pool;
  private readonly lease: Lease;
  constructor(pool: pg.Pool, lease: Lease) {
    this.pool = pool;
    this.lease = lease;
  }

  private async check(client: pg.PoolClient): Promise<void> {
    const r = await client.query(CHECK_SQL, [this.lease.runId, this.lease.fence, this.lease.owner]);
    if (r.rowCount === 0) throw new FencedError(this.lease);
  }

  // 单条语句：包成一个带 fence 校验的事务
  async query(...args: unknown[]): Promise<pg.QueryResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.check(client);
      const r = await (client.query as (...a: unknown[]) => Promise<pg.QueryResult>)(...args);
      await client.query("COMMIT");
      return r;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  // 多条语句：调用方自己 BEGIN，我们在 BEGIN 之后自动插入 fence 校验
  async connect(): Promise<pg.PoolClient> {
    const client = await this.pool.connect();
    const original = client.query.bind(client) as (...a: unknown[]) => Promise<pg.QueryResult>;
    const check = (c: pg.PoolClient) => this.check(c);
    const wrapped = async (...args: unknown[]) => {
      const r = await original(...args);
      if (typeof args[0] === "string" && args[0].trim().toUpperCase() === "BEGIN") await check(client);
      return r;
    };
    return new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === "query") return wrapped;
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as pg.PoolClient;
  }

  // 底层连接池是共享的，这里不能关
  async end(): Promise<void> {}
}

// 每个 run 一个 saver；建表由启动时的 setupCheckpointer 完成
export function createFencedSaver(pool: pg.Pool, lease: Lease): PostgresSaver {
  return new PostgresSaver(new FencedPool(pool, lease) as unknown as pg.Pool);
}

export async function setupCheckpointer(pool: pg.Pool): Promise<void> {
  const saver = new PostgresSaver(pool);
  await saver.setup();
}
