import type pg from "pg";

// 数据库迁移（plan.md M5）：agent_run、run_event、evidence、tool_invocation、result_blob、audit_log，
// 外加 model_usage（每日模型预算）和 eval_report（GET /eval/latest）。checkpoint 表由 PostgresSaver.setup() 建。
// 迁移只追加，不改已上线的条目；用 advisory lock 防止多个进程同时迁移。

const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: "core tables",
    sql: `
      CREATE TABLE IF NOT EXISTS agent_run (
        run_id          text PRIMARY KEY,
        agent           text NOT NULL,
        idempotency_key text NOT NULL UNIQUE,
        status          text NOT NULL,
        input           jsonb NOT NULL,
        dataset_id      text,
        report          jsonb,
        stats           jsonb,
        error           text,
        -- 租约与 fence（design.md §断点恢复；plan.md §3 #3）
        lease_owner     text,
        lease_until     timestamptz,
        fence           bigint NOT NULL DEFAULT 0,
        attempts        int NOT NULL DEFAULT 0,
        event_seq       int NOT NULL DEFAULT 0,
        trace_id        text,
        created_by      text,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now(),
        finished_at     timestamptz
      );
      CREATE INDEX IF NOT EXISTS agent_run_status_idx ON agent_run (status, lease_until);

      CREATE TABLE IF NOT EXISTS run_event (
        run_id  text NOT NULL REFERENCES agent_run(run_id) ON DELETE CASCADE,
        seq     int NOT NULL,
        type    text NOT NULL,
        payload jsonb NOT NULL,
        at      timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (run_id, seq)
      );

      CREATE TABLE IF NOT EXISTS evidence (
        run_id       text NOT NULL,
        evidence_id  text NOT NULL,
        source       text NOT NULL,
        level        smallint NOT NULL,
        stage        text,
        content_hash text NOT NULL,
        summary      text NOT NULL,
        payload      jsonb,
        result_ref   text,
        created_at   timestamptz NOT NULL,
        PRIMARY KEY (run_id, evidence_id)
      );

      -- 步骤去重（plan.md §3 #4）：executions 记录真正执行的次数，验收要求恒为 1
      CREATE TABLE IF NOT EXISTS tool_invocation (
        run_id     text NOT NULL,
        step_id    text NOT NULL,
        tool       text NOT NULL,
        args_hash  text NOT NULL,
        result     jsonb NOT NULL,
        summary    text NOT NULL,
        executions int NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (run_id, step_id)
      );

      CREATE TABLE IF NOT EXISTS result_blob (
        ref        text PRIMARY KEY,
        run_id     text NOT NULL,
        content    text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id      bigserial PRIMARY KEY,
        run_id  text,
        actor   text NOT NULL,
        action  text NOT NULL,
        detail  jsonb NOT NULL DEFAULT '{}'::jsonb,
        at      timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS audit_log_run_idx ON audit_log (run_id, at);

      CREATE TABLE IF NOT EXISTS model_usage (
        id                bigserial PRIMARY KEY,
        run_id            text,
        model             text NOT NULL,
        purpose           text NOT NULL,
        prompt_tokens     int NOT NULL,
        completion_tokens int NOT NULL,
        cost_usd          numeric(12, 6) NOT NULL DEFAULT 0,
        at                timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS model_usage_at_idx ON model_usage (at);

      CREATE TABLE IF NOT EXISTS eval_report (
        id         bigserial PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now(),
        mode       text NOT NULL,
        passed     boolean NOT NULL,
        summary    jsonb NOT NULL
      );
    `,
  },
  {
    id: 2,
    name: "queue bookkeeping and traceparent",
    sql: `
      ALTER TABLE agent_run ADD COLUMN IF NOT EXISTS traceparent text;
      ALTER TABLE agent_run ADD COLUMN IF NOT EXISTS enqueued_at timestamptz;
    `,
  },
  {
    id: 3,
    name: "action approvals",
    sql: `
      -- 报告里高风险动作的审批记录（design.md §补偿动作）：试执行、批准执行、驳回各记一行
      CREATE TABLE IF NOT EXISTS action_approval (
        id              bigserial PRIMARY KEY,
        run_id          text NOT NULL REFERENCES agent_run(run_id) ON DELETE CASCADE,
        action_index    int NOT NULL,
        action_type     text NOT NULL,
        idempotency_key text NOT NULL,
        payload         jsonb NOT NULL,
        decision        text NOT NULL,
        approver        text NOT NULL,
        ticket_id       text,
        result_status   text,
        result_message  text,
        result_detail   jsonb,
        at              timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS action_approval_run_idx ON action_approval (run_id, at);
    `,
  },
  {
    id: 4,
    name: "copilot sessions",
    sql: `
      -- Copilot 会话（plan-phase2.md M11）：run 停在反问 / 审批时，等待的内容和收到的回复放这里；
      -- 图的状态本身在 checkpoint 里，这张表只管"停在哪、拿什么恢复、最后结果"
      CREATE TABLE IF NOT EXISTS copilot_session (
        run_id      text PRIMARY KEY REFERENCES agent_run(run_id) ON DELETE CASCADE,
        request     text NOT NULL,
        pending     jsonb,
        resume      jsonb,
        result      jsonb,
        segments    int NOT NULL DEFAULT 0,
        updated_at  timestamptz NOT NULL DEFAULT now()
      );
      -- 审批人每次决定留痕（批准 / 驳回 / 要求修改），票据只记 id
      CREATE TABLE IF NOT EXISTS copilot_decision (
        id              bigserial PRIMARY KEY,
        run_id          text NOT NULL REFERENCES agent_run(run_id) ON DELETE CASCADE,
        kind            text NOT NULL,
        decision        text,
        approver        text,
        idempotency_key text,
        ticket_id       text,
        detail          jsonb,
        at              timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS copilot_decision_run_idx ON copilot_decision (run_id, at);
    `,
  },
];

export async function migrate(pool: pg.Pool): Promise<number[]> {
  const client = await pool.connect();
  const applied: number[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('marketpilot_migrate'))");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (id int PRIMARY KEY, name text NOT NULL, at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query<{ id: number }>("SELECT id FROM schema_migrations")).rows.map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await client.query("BEGIN");
      try {
        await client.query(m.sql);
        await client.query("INSERT INTO schema_migrations (id, name) VALUES ($1, $2)", [m.id, m.name]);
        await client.query("COMMIT");
        applied.push(m.id);
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('marketpilot_migrate'))").catch(() => undefined);
    client.release();
  }
  return applied;
}
