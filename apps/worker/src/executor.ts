import { compileRcaGraph, type RcaDeps, runRca } from "@marketpilot/agents-rca";
import type { MarketingReadPort, RunEventDraft } from "@marketpilot/contracts";
import { type BreakerRegistry, createReadPortTools, type ModelGateway, ToolRegistry } from "@marketpilot/harness";
import type { Ontology } from "@marketpilot/operators";
import { context } from "@opentelemetry/api";
import type pg from "pg";
import { CoalescingEmitter } from "./coalesce.js";
import { log as ctxLog, runContext } from "./context.js";
import { RunRepo, type RunRow } from "./db/runs.js";
import { AuditLog, PgEvidenceStore, PgInvocationLog, PgResultStore } from "./db/stores.js";
import { createFencedSaver, FencedError } from "./fenced-checkpointer.js";
import { DEFAULT_LEASE, LeaseKeeper, type LeaseOptions } from "./lease.js";
import { RunTracing } from "./run-tracing.js";
import { contextFromTraceparent, traceIdFromTraceparent, withSpan } from "./telemetry.js";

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
  // 事件落库；默认 RunRepo.appendEvent（落库后 NOTIFY）
  sink?: (e: RunEventDraft) => Promise<void>;
  // message.delta 合并间隔
  deltaFlushMs?: number;
  maxAttempts?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface ExecOptions {
  // 队列消息带来的 traceparent；没有就用 run 记录里的
  traceparent?: string;
  // 进程优雅退出时 abort：停在当前节点，让出租约给别的 worker
  drain?: AbortSignal;
}

export type ExecOutcome = "DONE" | "FAILED" | "CANCELLED" | "SKIPPED" | "LOST" | "RETRY" | "DRAINED";

export async function executeRun(d: ExecutorDeps, runId: string, opts: ExecOptions = {}): Promise<ExecOutcome> {
  const runs = new RunRepo(d.pool);
  const keeper = await LeaseKeeper.acquire(runs, runId, d.owner, d.lease ?? DEFAULT_LEASE);
  if (!keeper) return "SKIPPED";
  try {
    const run = (await runs.get(runId))!;
    const traceparent = opts.traceparent ?? run.traceparent ?? undefined;
    const store = { runId, worker: d.owner, ...(traceparent ? { traceId: traceIdFromTraceparent(traceparent)! } : {}) };
    return await runContext.run(store, () =>
      withSpan("rca.run", { "run.id": runId, "run.fence": keeper.lease.fence, "run.attempt": run.attempts, "worker.id": d.owner }, () => execute(d, runs, keeper, run, opts), contextFromTraceparent(traceparent)),
    );
  } finally {
    keeper.stop();
  }
}

async function execute(d: ExecutorDeps, runs: RunRepo, keeper: LeaseKeeper, run: RunRow, opts: ExecOptions): Promise<ExecOutcome> {
  const log = d.log ?? ctxLog;
  const lease = keeper.lease;
  const runId = run.runId;
  const tracing = new RunTracing(context.active());
  const coalescer = new CoalescingEmitter(d.sink ?? (async (e) => void (await runs.appendEvent(e))), d.deltaFlushMs ?? 1000);
  const emit = tracing.wrapEmit(coalescer.emit);
  const audit = new AuditLog(d.pool);
  const signal = opts.drain ? AbortSignal.any([keeper.lost.signal, opts.drain]) : keeper.lost.signal;

  try {
    log("run 开始", { fence: lease.fence, attempt: run.attempts });
    if (run.attempts === 1) await emit({ runId, type: "run.started", payload: { agent: run.agent, ...(run.traceId ? { traceId: run.traceId } : {}) } });
    await audit.write(runId, d.owner, "run.lease_acquired", { fence: lease.fence, attempt: run.attempts });

    const { port, reportedAt } = await d.portFor(run);
    const registry = new ToolRegistry();
    for (const t of createReadPortTools(port)) registry.register(t);
    const recordAudit = audit.toolRecorder(d.owner);
    const deps: RcaDeps = {
      registry,
      ontology: d.ontology,
      model: tracing.wrapModel(d.modelFor(run)),
      evidence: new PgEvidenceStore(d.pool),
      results: new PgResultStore(d.pool),
      invocations: new PgInvocationLog(d.pool),
      breakers: d.breakers,
      emit,
      record: async (r) => {
        tracing.recordTool(r);
        await recordAudit(r);
      },
    };
    const graph = compileRcaGraph(deps, { checkpointer: createFencedSaver(d.pool, lease) });
    const input = { ...run.input, ...(run.input.reportedAt || !reportedAt ? {} : { reportedAt }) };
    const state = await runRca(graph, { runId, input, signal });
    await coalescer.flush();
    tracing.endNode();

    const report = state.finalReport!;
    const stats = { steps: state.steps, modelRounds: state.modelRounds, durationMs: Date.now() - Date.parse(run.createdAt) };
    if (!(await runs.finish(lease, "DONE", { report, stats }))) return "LOST";
    await emit({ runId, type: "run.completed", payload: { report, stats } });
    log("run 完成", { verdict: report.verdict, steps: stats.steps });
    return "DONE";
  } catch (err) {
    await coalescer.flush().catch(() => undefined);
    tracing.endNode();
    const current = await runs.get(runId).catch(() => undefined);
    if (current?.status === "CANCELLED") {
      await emit({ runId, type: "run.cancelled", payload: { reason: "用户取消" } }).catch(() => undefined);
      return "CANCELLED";
    }
    // 优雅退出：让出租约，调用方重新入队
    if (opts.drain?.aborted && !keeper.lost.signal.aborted) {
      await runs.releaseLease(lease);
      log("优雅退出，让出租约", { fence: lease.fence });
      return "DRAINED";
    }
    // 租约被接管：什么都不写，交给新 worker
    if (err instanceof FencedError || keeper.lost.signal.aborted) {
      log("租约丢失，停止执行", { fence: lease.fence });
      return "LOST";
    }
    const message = err instanceof Error ? err.message : String(err);
    log("run 出错", { message });
    if ((current?.attempts ?? 1) < (d.maxAttempts ?? 3)) {
      // 让出租约，由 reaper 重新入队，从 checkpoint 继续
      await runs.releaseLease(lease);
      return "RETRY";
    }
    if (await runs.finish(lease, "FAILED", { error: message })) {
      await emit({ runId, type: "run.failed", payload: { message } }).catch(() => undefined);
    }
    return "FAILED";
  }
}
