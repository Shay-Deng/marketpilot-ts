import type pg from "pg";

// 数据库迁移（plan.md M5）：agent_run、run_event、evidence、tool_invocation、result_blob、audit_log，
// 外加 model_usage（每日模型预算）和 eval_report（GET /eval/latest）。checkpoint 表由 PostgresSaver.setup() 建。
// 迁移只追加，不改已上线的条目；用 advisory lock 防止多个进程同时迁移。
// id 7 已作废（风控研判的处置审批表，下架前没上过线；本机库里可能还有这条记录），新迁移从 8 开始。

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
  {
    id: 5,
    name: "knowledge base",
    sql: `
      -- 知识库（design.md §知识检索、§数据模型 knowledge_chunk；plan-phase2.md M14）
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE IF NOT EXISTS knowledge_chunk (
        chunk_id    text PRIMARY KEY,
        -- 一份文档的一个版本由 (doc_key, version, valid_from) 确定；当前版本 valid_to 为空
        doc_key     text NOT NULL,
        source      text NOT NULL,
        -- 跨版本稳定的段落标识（召回评测按它比对）
        anchor      text NOT NULL,
        version     text NOT NULL,
        valid_from  timestamptz NOT NULL,
        valid_to    timestamptz,
        -- PUBLIC 只有活动规则，能出现在给用户的答复里；其余 STAFF
        visibility  text NOT NULL,
        activity_id text,
        title       text NOT NULL,
        content     text NOT NULL,
        -- 走元数据精确匹配的串：故障码、表名、阶段
        exact_keys  text[] NOT NULL DEFAULT '{}',
        -- 入库时用 Intl.Segmenter 分好的词（不装 zhparser）
        tokens      tsvector NOT NULL,
        embedding   vector(1024),
        embed_model text,
        meta        jsonb NOT NULL DEFAULT '{}',
        created_at  timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS knowledge_chunk_doc_idx ON knowledge_chunk (doc_key, valid_to);
      CREATE INDEX IF NOT EXISTS knowledge_chunk_tokens_idx ON knowledge_chunk USING gin (tokens);
      CREATE INDEX IF NOT EXISTS knowledge_chunk_exact_idx ON knowledge_chunk USING gin (exact_keys);
      -- HNSW 用 pgvector 默认参数 m=16、ef_construction=64，查询时把 ef_search 调到 100
      CREATE INDEX IF NOT EXISTS knowledge_chunk_embedding_idx ON knowledge_chunk USING hnsw (embedding vector_cosine_ops);

      -- 代码方法摘要缓存：键是方法原文哈希 + 模型名，原文没变就不再调模型
      CREATE TABLE IF NOT EXISTS knowledge_summary_cache (
        cache_key  text PRIMARY KEY,
        summary    text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      -- 员工确认结案：确认过的报告才进知识库
      CREATE TABLE IF NOT EXISTS case_confirmation (
        run_id       text PRIMARY KEY REFERENCES agent_run(run_id) ON DELETE CASCADE,
        confirmed_by text NOT NULL,
        note         text,
        chunk_id     text,
        at           timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: 6,
    name: "opinion fast path",
    sql: `
      -- 舆情快路径（design §Agent③；plan-phase2.md M15）
      -- 文本流里每一条的分类结果：给员工抽检、待人工复核、选代表用户；sim_label 只有文本生成器的数据有，分类不读它
      CREATE TABLE IF NOT EXISTS opinion_text (
        text_id     text PRIMARY KEY,
        source      text NOT NULL,
        activity_id text NOT NULL,
        user_id     text NOT NULL,
        text        text NOT NULL,
        at          timestamptz NOT NULL,
        has_draw    boolean NOT NULL DEFAULT false,
        label       text,
        level       text NOT NULL,
        confidence  real NOT NULL,
        detail      text NOT NULL DEFAULT '',
        suspicious  boolean NOT NULL DEFAULT false,
        sim_label   text,
        sim_scenario text,
        reviewed_label text,
        reviewed_by text,
        reviewed_at timestamptz,
        classified_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS opinion_text_act_idx ON opinion_text (activity_id, label, at);
      CREATE INDEX IF NOT EXISTS opinion_text_review_idx ON opinion_text (classified_at) WHERE level = 'NONE' AND reviewed_at IS NULL;

      -- 第 2 级的已标注样本：种子样本 + 人审过的（审过立即生效）
      CREATE TABLE IF NOT EXISTS opinion_sample (
        sample_id   text NOT NULL,
        embed_model text NOT NULL,
        label       text NOT NULL,
        text        text NOT NULL,
        origin      text NOT NULL,
        embedding   vector(1024) NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (sample_id, embed_model)
      );
      CREATE INDEX IF NOT EXISTS opinion_sample_embedding_idx ON opinion_sample USING hnsw (embedding vector_cosine_ops);

      -- 突发事件：同一 (活动, 标签) 的一次突发跨多少窗口都是一条；判定数字都是代码算的
      CREATE TABLE IF NOT EXISTS opinion_incident (
        incident_key text PRIMARY KEY,
        activity_id  text NOT NULL,
        label        text NOT NULL,
        status       text NOT NULL,
        started_at   timestamptz NOT NULL,
        alerted_at   timestamptz NOT NULL,
        last_burst_at timestamptz NOT NULL,
        closed_at    timestamptz,
        affected     int NOT NULL,
        peak_affected int NOT NULL,
        rate         real,
        baseline     real,
        mode         text NOT NULL,
        decision     jsonb NOT NULL,
        sample_text_id text,
        created_at   timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS opinion_incident_open_idx ON opinion_incident (activity_id, label) WHERE status = 'OPEN';

      -- 舆情触发的 RCA：每个 incident 最多两次（开始一次，影响人数翻倍复查一次）
      CREATE TABLE IF NOT EXISTS opinion_incident_run (
        incident_key text NOT NULL REFERENCES opinion_incident(incident_key) ON DELETE CASCADE,
        seq          int NOT NULL,
        run_id       text NOT NULL REFERENCES agent_run(run_id) ON DELETE CASCADE,
        at           timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (incident_key, seq)
      );
    `,
  },
  {
    // 舆情去掉"薅羊毛攻略外传"标签（2026-12-07）：清掉这个标签的种子样本、文本和突发事件，免得近邻分类还投出已经不存在的标签
    id: 8,
    name: "drop opinion label EXPLOIT_LEAK",
    sql: `
      DELETE FROM opinion_sample WHERE label = 'EXPLOIT_LEAK';
      DELETE FROM opinion_incident WHERE label = 'EXPLOIT_LEAK';
      DELETE FROM opinion_text WHERE label = 'EXPLOIT_LEAK' OR sim_label = 'EXPLOIT_LEAK' OR reviewed_label = 'EXPLOIT_LEAK';
    `,
  },
  {
    // 舆情收敛为工单分诊与归并（design.md §工作流③、§核心表）：
    //   删掉舆情的文本、向量样本库（opinion_sample；pgvector 和知识库不动）、突发事件；建工单、incident、组、补发卡
    id: 9,
    name: "ticket triage and incidents",
    sql: `
      DROP TABLE IF EXISTS opinion_incident_run;
      DROP TABLE IF EXISTS opinion_incident;
      DROP TABLE IF EXISTS opinion_sample;
      DROP TABLE IF EXISTS opinion_text;

      -- 工单：先落库，worker 的分诊循环领走处理（三路信号和合并结果都记下来）
      CREATE TABLE IF NOT EXISTS ticket (
        ticket_id     text PRIMARY KEY,
        source        text NOT NULL,
        user_id       text NOT NULL,
        activity_id   text NOT NULL,
        content       text NOT NULL,
        category      text NOT NULL,
        draw_at       timestamptz,
        draw_award_id text,
        reported_at   timestamptz NOT NULL,
        created_by    text,
        status        text NOT NULL DEFAULT 'NEW',
        label         text,
        signals       jsonb,
        extract       jsonb,
        run_id        text,
        incident_key  text,
        reply         text,
        error         text,
        claimed_by    text,
        claimed_at    timestamptz,
        triaged_at    timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ticket_todo_idx ON ticket (created_at) WHERE status IN ('NEW', 'TRIAGING');
      CREATE INDEX IF NOT EXISTS ticket_created_idx ON ticket (created_at DESC);

      -- incident：同一 (活动, 标签) 的同类工单；同一时刻每个 (活动, 标签) 最多一个进行中的
      CREATE TABLE IF NOT EXISTS ticket_incident (
        incident_key   text PRIMARY KEY,
        activity_id    text NOT NULL,
        label          text NOT NULL,
        status         text NOT NULL,
        opened_at      timestamptz NOT NULL,
        last_ticket_at timestamptz NOT NULL,
        closed_at      timestamptz,
        burst          boolean NOT NULL DEFAULT false,
        burst_at       timestamptz,
        burst_reason   text
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ticket_incident_open_idx ON ticket_incident (activity_id, label) WHERE status = 'OPEN';

      -- incident 里的每个用户：分组键、核对状态、补发进度；也是后台核对队列（按 rank 取）
      CREATE TABLE IF NOT EXISTS incident_member (
        ticket_id     text PRIMARY KEY,
        incident_key  text NOT NULL REFERENCES ticket_incident(incident_key) ON DELETE CASCADE,
        user_id       text NOT NULL,
        activity_id   text NOT NULL,
        rank          int NOT NULL,
        status        text NOT NULL,
        group_key     text,
        kind          text,
        order_id      text,
        award_id      text,
        ticket_text   text NOT NULL,
        claim         text NOT NULL,
        reported_at   timestamptz NOT NULL,
        draw_at       timestamptz,
        draw_award_id text,
        mismatches    int NOT NULL DEFAULT 0,
        card_id       text,
        result        text,
        updated_at    timestamptz NOT NULL DEFAULT now(),
        UNIQUE (incident_key, rank)
      );
      CREATE INDEX IF NOT EXISTS incident_member_due_idx ON incident_member (rank) WHERE status IN ('PENDING', 'VERIFY');
      CREATE INDEX IF NOT EXISTS incident_member_group_idx ON incident_member (incident_key, group_key, status);

      -- 组：分组键 = 阶段 + 不变量 + 错误码；每组一个代表的 RCA run 和代码归类的结论
      CREATE TABLE IF NOT EXISTS incident_group (
        incident_key  text NOT NULL REFERENCES ticket_incident(incident_key) ON DELETE CASCADE,
        group_key     text NOT NULL,
        kind          text NOT NULL,
        stage         text,
        invariant_id  text,
        code          text,
        rep_ticket_id text,
        run_id        text,
        attempts      int NOT NULL DEFAULT 0,
        verdict       text,
        expected_code text,
        conclusion    text,
        divergent     boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (incident_key, group_key)
      );
      CREATE INDEX IF NOT EXISTS incident_group_run_idx ON incident_group (run_id);

      -- 按人补发的批量审批卡：每张最多 50 人，每个人的补发仍是独立的命令和幂等键
      CREATE TABLE IF NOT EXISTS reissue_card (
        card_id      text PRIMARY KEY,
        incident_key text NOT NULL REFERENCES ticket_incident(incident_key) ON DELETE CASCADE,
        group_key    text NOT NULL,
        run_id       text,
        status       text NOT NULL,
        created_at   timestamptz NOT NULL DEFAULT now(),
        decided_by   text,
        decided_at   timestamptz
      );
      CREATE INDEX IF NOT EXISTS reissue_card_incident_idx ON reissue_card (incident_key, created_at);
    `,
  },
  {
    id: 10,
    name: "solo rca for no-break members, manual queue",
    sql: `
      -- 无断点的组员逐人单独排查（design §无断点的工单与人工队列）
      ALTER TABLE incident_member ADD COLUMN IF NOT EXISTS run_id text;
      ALTER TABLE incident_member ADD COLUMN IF NOT EXISTS solo_at timestamptz;
      ALTER TABLE incident_member ADD COLUMN IF NOT EXISTS expected_code text;
      CREATE INDEX IF NOT EXISTS incident_member_run_idx ON incident_member (run_id) WHERE run_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS incident_member_solo_idx ON incident_member (incident_key, solo_at) WHERE solo_at IS NOT NULL;
      -- 人工队列：转人工的组员（按状态查）、分诊失败或规则答疑没命中的工单
      CREATE INDEX IF NOT EXISTS incident_member_manual_idx ON incident_member (updated_at DESC) WHERE status = 'MANUAL';
      -- 人工答复
      ALTER TABLE ticket ADD COLUMN IF NOT EXISTS replied_by text;
      ALTER TABLE ticket ADD COLUMN IF NOT EXISTS replied_at timestamptz;
    `,
  },
  {
    id: 11,
    name: "draw distribution check on result-wrong bursts",
    sql: `
      -- 出奖分布检验（design §工作流③ 概率类投诉）：NORMAL / DEVIATED / INSUFFICIENT
      ALTER TABLE ticket_incident ADD COLUMN IF NOT EXISTS prob_check text;
      ALTER TABLE ticket_incident ADD COLUMN IF NOT EXISTS prob_check_at timestamptz;
      ALTER TABLE ticket_incident ADD COLUMN IF NOT EXISTS prob_check_detail text;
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
