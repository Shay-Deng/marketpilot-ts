import { suggestedActions } from "@marketpilot/agents-rca";
import type { KnowledgePort, RcaReport } from "@marketpilot/contracts";
import { type FetchJson, KnowledgeIngest, kbModelsFromEnv, PgKnowledgeStore, Retriever } from "@marketpilot/knowledge";
import type { Ontology } from "@marketpilot/operators";
import type pg from "pg";

// 知识库的组合根（plan-phase2.md M14）：worker 和 gateway 共用
//   检索：PgKnowledgeStore + 百炼向量 / 精排（KB_MODE=mock 时用哈希向量和词覆盖率精排）
//   入库：启动时写故障码；配了真实底座再写配置字典和所有活动的规则，之后每 KB_RULES_REFRESH_MS 刷新一次规则
//   代码摘要不在这里：只由 scripts/kb-ingest-code 在私有服务器上手动跑（plan-phase2.md D6）

export interface KnowledgeRuntime {
  mode: "real" | "mock";
  port: KnowledgePort;
  ingest: KnowledgeIngest;
  store: PgKnowledgeStore;
  // 刷新一场活动的规则（同一场活动 30 秒内只刷一次）
  refreshRules(activityId: string): Promise<void>;
  // 启动时的全量入库；返回各知识源的统计
  bootstrap(): Promise<Record<string, unknown>>;
  // 员工确认结案后入库
  ingestCase(c: { runId: string; claim: string; report: RcaReport; confirmedBy: string; note?: string }, at: Date): Promise<string | null>;
}

const REFRESH_MIN_MS = 30_000;

export function createKnowledge(
  pool: pg.Pool,
  env: Record<string, string | undefined>,
  o: { fetchJson: FetchJson | null; ontology: Ontology; log: (msg: string, extra?: Record<string, unknown>) => void },
): KnowledgeRuntime {
  const { mode, embedder, reranker } = kbModelsFromEnv(env);
  const store = new PgKnowledgeStore(pool);
  const ingest = new KnowledgeIngest({ store, embedder, log: o.log });
  const port = new Retriever({ store, embedder, reranker, log: o.log });
  const lastRefresh = new Map<string, number>();

  return {
    mode,
    port,
    ingest,
    store,
    async refreshRules(activityId) {
      if (!o.fetchJson) return;
      const last = lastRefresh.get(activityId) ?? 0;
      if (Date.now() - last < REFRESH_MIN_MS) return;
      lastRefresh.set(activityId, Date.now());
      await ingest.activityRules(o.fetchJson, activityId);
    },
    async bootstrap() {
      // 多个 worker 同时启动时只让一个入库（会话级咨询锁），其他的跳过，省得重复调向量接口
      const client = await pool.connect();
      try {
        const got = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext('kb-bootstrap')) AS ok");
        if (!got.rows[0]?.ok) return { skipped: "另一个进程正在入库" };
        try {
          const out: Record<string, unknown> = { mode, embedModel: embedder.model };
          const failed: string[] = [];
          // 各知识源分开入库：一个源失败不拖累其他源
          const step = async (name: string, fn: () => Promise<unknown>) => {
            try {
              out[name] = await fn();
            } catch (err) {
              failed.push(name);
              out[name] = { error: String(err) };
            }
          };
          await step("codes", () => ingest.ontologyCodes(o.ontology, suggestedActions));
          if (o.fetchJson) {
            const fetchJson = o.fetchJson;
            await step("rules", () => ingest.allActivityRules(fetchJson));
            await step("dict", () => ingest.schemaDict(fetchJson));
          }
          if (failed.length) out["failed"] = failed;
          return out;
        } finally {
          await client.query("SELECT pg_advisory_unlock(hashtext('kb-bootstrap'))");
        }
      } finally {
        client.release();
      }
    },
    async ingestCase(c, at) {
      const r = await ingest.confirmedCase(c, at);
      const cur = await pool.query<{ chunk_id: string }>("SELECT chunk_id FROM knowledge_chunk WHERE doc_key = $1 AND valid_to IS NULL LIMIT 1", [`case:${c.runId}`]);
      return r.chunks ? (cur.rows[0]?.chunk_id ?? null) : null;
    },
  };
}
