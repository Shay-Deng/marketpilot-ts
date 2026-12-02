import { compileRcaGraph, type RcaDeps, runRca } from "@marketpilot/agents-rca";
import type { MarketingReadPort, RunEventDraft } from "@marketpilot/contracts";
import { type BreakerRegistry, createReadPortTools, type ModelGateway, ToolRegistry } from "@marketpilot/harness";
import type { Ontology } from "@marketpilot/operators";
import type pg from "pg";
import { RunRepo, type RunRow } from "./db/runs.js";
import { AuditLog, PgEvidenceStore, PgInvocationLog, PgResultStore } from "./db/stores.js";
import { createFencedSaver, FencedError } from "./fenced-checkpointer.js";
import { DEFAULT_LEASE, LeaseKeeper, type LeaseOptions } from "./lease.js";

// 执行一个 run（design.md §执行状态机、§断点恢复、§取消）：
// 抢租约 → 用 fence 保护的 checkpointer 跑图（已有 checkpoint 就从断点继续）→ 受 fence 保护地收尾

export interface ExecutorDeps {
  pool: pg.Pool;
  owner: string;
  ontology: Ontology;
  breakers: BreakerRegistry;
  modelFor: (run: RunRow) => ModelGateway;
  // 按 run 选读端口：仿真数据集或真实底座；reportedAt 是数据集的"当前时刻"
  portFor: (run: RunRow) => Promise<{ port: MarketingReadPort; reportedAt?: string }>;
  lease?: LeaseOptions;
  // 事件推送：默认直接落库；gateway 订阅 NOTIFY
  emit?: (e: RunEventDraft) => Promise<void>;
  maxAttempts?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export type ExecOutcome = "DONE" | "FAILED" | "CANCELLED" | "SKIPPED" | "LOST" | "RETRY";

export async function executeRun(d: ExecutorDeps, runId: string): Promise<ExecOutcome> {
  const runs = new RunRepo(d.pool);
  const log = d.log ?? (() => undefined);
  const keeper = await LeaseKeeper.acquire(runs, runId, d.owner, d.lease ?? DEFAULT_LEASE);
  if (!keeper) return "SKIPPED";
  const lease = keeper.lease;
  const emit = d.emit ?? (async (e: RunEventDraft) => void (await runs.appendEvent(e)));
  const audit = new AuditLog(d.pool);
  const started = Date.now();

  try {
    const run = (await runs.get(runId))!;
    log("run 开始", { runId, fence: lease.fence, attempt: run.attempts });
    if (run.attempts === 1) await emit({ runId, type: "run.started", payload: { agent: run.agent, ...(run.traceId ? { traceId: run.traceId } : {}) } });
    await audit.write(runId, d.owner, "run.lease_acquired", { fence: lease.fence, attempt: run.attempts });

    const { port, reportedAt } = await d.portFor(run);
    const registry = new ToolRegistry();
    for (const t of createReadPortTools(port)) registry.register(t);
    const deps: RcaDeps = {
      registry,
      ontology: d.ontology,
      model: d.modelFor(run),
      evidence: new PgEvidenceStore(d.pool),
      results: new PgResultStore(d.pool),
      invocations: new PgInvocationLog(d.pool),
      breakers: d.breakers,
      emit,
      record: audit.toolRecorder(d.owner),
    };
    const graph = compileRcaGraph(deps, { checkpointer: createFencedSaver(d.pool, lease) });
    const input = { ...run.input, ...(run.input.reportedAt || !reportedAt ? {} : { reportedAt }) };
    const state = await runRca(graph, { runId, input, signal: keeper.lost.signal });

    const report = state.finalReport!;
    const stats = { steps: state.steps, modelRounds: state.modelRounds, durationMs: Date.now() - Date.parse(run.createdAt) };
    if (!(await runs.finish(lease, "DONE", { report, stats }))) return "LOST";
    await emit({ runId, type: "run.completed", payload: { report, stats } });
    log("run 完成", { runId, verdict: report.verdict, steps: stats.steps, ms: Date.now() - started });
    return "DONE";
  } catch (err) {
    const current = await runs.get(runId).catch(() => undefined);
    if (current?.status === "CANCELLED") {
      await emit({ runId, type: "run.cancelled", payload: { reason: "用户取消" } }).catch(() => undefined);
      return "CANCELLED";
    }
    // 租约被接管：什么都不写，交给新 worker
    if (err instanceof FencedError || keeper.lost.signal.aborted) {
      log("租约丢失，停止执行", { runId, fence: lease.fence });
      return "LOST";
    }
    const message = err instanceof Error ? err.message : String(err);
    log("run 出错", { runId, message });
    if ((current?.attempts ?? 1) < (d.maxAttempts ?? 3)) {
      // 让出租约，由 reaper 重新入队，从 checkpoint 继续
      await runs.releaseLease(lease);
      return "RETRY";
    }
    if (await runs.finish(lease, "FAILED", { error: message })) {
      await emit({ runId, type: "run.failed", payload: { message } }).catch(() => undefined);
    }
    return "FAILED";
  } finally {
    keeper.stop();
  }
}
