import { compileCopilotGraph, runCopilot } from "@marketpilot/agents-copilot";
import { runFaq } from "@marketpilot/agents-faq";
import { compileRcaGraph, type RcaDeps, runRca } from "@marketpilot/agents-rca";
import { compileRiskGraph, type RiskPorts, runRisk } from "@marketpilot/agents-risk";
import { type CopilotConfigPort, CopilotRunInput, type KnowledgePort, type MarketingCommandPort, type MarketingReadPort, type RunEventDraft } from "@marketpilot/contracts";
import { type BreakerRegistry, createKnowledgeTool, createReadPortTools, type ModelGateway, ToolRegistry } from "@marketpilot/harness";
import type { Ontology } from "@marketpilot/operators";
import { context } from "@opentelemetry/api";
import type pg from "pg";
import { CoalescingEmitter } from "./coalesce.js";
import { log as ctxLog, runContext } from "./context.js";
import { CopilotSessionRepo } from "./db/copilot.js";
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
  // Copilot 的配置读端口和命令端口；没配置真实底座时为空，Copilot run 直接失败
  copilotFor?: (run: RunRow) => { config: CopilotConfigPort; commands: MarketingCommandPort } | null;
  // 知识检索（plan-phase2.md M14）：RCA 多一个只读工具 searchKnowledge（员工范围）；faq run 用 PUBLIC 范围查活动规则
  knowledge?: {
    port: KnowledgePort;
    // RCA 是否挂 searchKnowledge（KB_RCA_TOOL=off 时不挂，用来做前后对比）
    rcaTool: boolean;
    // 答疑前刷新这场活动的规则（规则改了就出新版本）；失败不影响答疑
    refreshRules?: (activityId: string) => Promise<void>;
  };
  // 风控研判（plan-phase2.md M16）：批次、中台、增长系统、活动配置、舆情样本的只读端口；没接真实底座时为空，研判 run 直接失败
  riskPorts?: RiskPorts | null;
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

// PARKED：Copilot 停在反问 / 审批，等回复后重新入队
export type ExecOutcome = "DONE" | "FAILED" | "CANCELLED" | "SKIPPED" | "LOST" | "RETRY" | "DRAINED" | "PARKED";

export async function executeRun(d: ExecutorDeps, runId: string, opts: ExecOptions = {}): Promise<ExecOutcome> {
  const runs = new RunRepo(d.pool);
  const keeper = await LeaseKeeper.acquire(runs, runId, d.owner, d.lease ?? DEFAULT_LEASE);
  if (!keeper) return "SKIPPED";
  try {
    const run = (await runs.get(runId))!;
    const traceparent = opts.traceparent ?? run.traceparent ?? undefined;
    const store = { runId, worker: d.owner, ...(traceparent ? { traceId: traceIdFromTraceparent(traceparent)! } : {}) };
    return await runContext.run(store, () =>
      withSpan(`${run.agent}.run`, { "run.id": runId, "run.fence": keeper.lease.fence, "run.attempt": run.attempts, "worker.id": d.owner }, () => execute(d, runs, keeper, run, opts), contextFromTraceparent(traceparent)),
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
    // Copilot 恢复后 attempts 会清零重来，"开始"事件只在第一段发
    const firstSegment = run.agent !== "copilot" || ((await new CopilotSessionRepo(d.pool).get(runId))?.segments ?? 0) === 0;
    if (run.attempts === 1 && firstSegment) await emit({ runId, type: "run.started", payload: { agent: run.agent, ...(run.traceId ? { traceId: run.traceId } : {}) } });
    await audit.write(runId, d.owner, "run.lease_acquired", { fence: lease.fence, attempt: run.attempts });

    if (run.agent === "copilot") return await executeCopilot(d, runs, keeper, run, { emit, coalescer, tracing, audit, signal, log });
    if (run.agent === "faq") return await executeFaq(d, runs, keeper, run, { emit, coalescer, tracing, audit, signal, log });
    if (run.agent === "risk") return await executeRisk(d, runs, keeper, run, { emit, coalescer, tracing, audit, signal, log });

    const { port, reportedAt } = await d.portFor(run);
    const registry = new ToolRegistry();
    for (const t of createReadPortTools(port)) registry.register(t);
    // 只查真实底座时挂知识检索：仿真数据集的 run 用不上底座的知识
    if (d.knowledge?.rcaTool && !run.datasetId) registry.register(createKnowledgeTool(d.knowledge.port, "STAFF"));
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

// "规则看不懂"类反馈的答疑（plan-phase2.md M14）：没有 checkpoint，中途被打断就整段重跑（检索结果按 stepId 去重复用）
async function executeFaq(d: ExecutorDeps, runs: RunRepo, keeper: LeaseKeeper, run: RunRow, c: ExecCtx): Promise<ExecOutcome> {
  const runId = run.runId;
  if (!d.knowledge) throw new Error("没有配置知识库，规则答疑不可用");
  const activityId = run.input.activityId;
  if (!activityId) throw new Error("规则答疑缺少活动 id");
  const question = run.input.ticketText.slice(run.input.ticketText.indexOf("反馈：") + 3) || run.input.ticketText;
  try {
    await d.knowledge.refreshRules?.(activityId);
  } catch (err) {
    c.log("刷新活动规则失败，用库里已有的版本", { activityId, err: String(err) });
  }
  const registry = new ToolRegistry().register(createKnowledgeTool(d.knowledge.port, "PUBLIC"));
  const recordAudit = c.audit.toolRecorder(d.owner);
  const report = await runFaq(
    {
      registry,
      model: c.tracing.wrapModel(d.modelFor(run)),
      evidence: new PgEvidenceStore(d.pool),
      results: new PgResultStore(d.pool),
      invocations: new PgInvocationLog(d.pool),
      breakers: d.breakers,
      emit: c.emit,
      record: async (r) => {
        c.tracing.recordTool(r);
        await recordAudit(r);
      },
    },
    // 规则按用户问的那一刻（从抽奖记录点进来时是那次抽奖）生效的版本
    { runId, question, activityId, ...((run.input.drawAt ?? run.input.reportedAt) ? { at: (run.input.drawAt ?? run.input.reportedAt)! } : {}) },
    c.signal,
  );
  await c.coalescer.flush();
  c.tracing.endNode();
  const durationMs = Date.now() - Date.parse(run.createdAt);
  if (!(await runs.finish(keeper.lease, "DONE", { report, stats: { steps: 2, modelRounds: report.mode === "NO_MATCH" ? 0 : 1, durationMs } }))) return "LOST";
  await c.emit({ runId, type: "faq.completed", payload: { report, durationMs } });
  c.log("答疑完成", { mode: report.mode, citations: report.citations.length });
  return "DONE";
}

// 风控研判（plan-phase2.md M16）：和 RCA 同一套骨架，checkpoint 受 fence 保护；跑完写研判报告，处置走审批卡
async function executeRisk(d: ExecutorDeps, runs: RunRepo, keeper: LeaseKeeper, run: RunRow, c: ExecCtx): Promise<ExecOutcome> {
  const runId = run.runId;
  if (!d.riskPorts) throw new Error("没有配置真实底座（AGENT_ADAPTER_URL），风控研判不可用");
  const risk = run.input.risk;
  if (!risk) throw new Error("研判 run 缺少唤醒包（input.risk）");
  const recordAudit = c.audit.toolRecorder(d.owner);
  const graph = compileRiskGraph(
    {
      ports: d.riskPorts,
      model: c.tracing.wrapModel(d.modelFor(run)),
      evidence: new PgEvidenceStore(d.pool),
      results: new PgResultStore(d.pool),
      invocations: new PgInvocationLog(d.pool),
      breakers: d.breakers,
      emit: c.emit,
      record: async (r) => {
        c.tracing.recordTool(r);
        await recordAudit(r);
      },
    },
    { checkpointer: createFencedSaver(d.pool, keeper.lease) },
  );
  const state = await runRisk(graph, { runId, input: { activityId: risk.activityId, trigger: risk.trigger, ticketText: run.input.ticketText }, signal: c.signal });
  await c.coalescer.flush();
  c.tracing.endNode();
  const brief = state.brief!;
  const durationMs = Date.now() - Date.parse(run.createdAt);
  if (!(await runs.finish(keeper.lease, "DONE", { report: brief, stats: { steps: state.steps, modelRounds: state.modelRounds, durationMs } }))) return "LOST";
  await c.emit({ runId, type: "risk.completed", payload: { brief, durationMs } });
  c.log("研判完成", { verdict: brief.verdict, confidence: brief.confidence, urgency: brief.urgency, actions: brief.actions.length });
  return "DONE";
}

interface ExecCtx {
  emit: (e: RunEventDraft) => Promise<void>;
  coalescer: CoalescingEmitter;
  tracing: RunTracing;
  audit: AuditLog;
  signal: AbortSignal;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

// Copilot（plan-phase2.md M11）：带着上次收到的回复从 checkpoint 继续；停在 interrupt 就落库"停车"，跑完写结果
async function executeCopilot(d: ExecutorDeps, runs: RunRepo, keeper: LeaseKeeper, run: RunRow, c: ExecCtx): Promise<ExecOutcome> {
  const lease = keeper.lease;
  const runId = run.runId;
  const sessions = new CopilotSessionRepo(d.pool);
  const ports = d.copilotFor?.(run) ?? null;
  if (!ports) throw new Error("没有配置真实底座（AGENT_ADAPTER_URL），Copilot 不可用");
  const session = await sessions.get(runId);
  if (!session) throw new Error(`Copilot 会话 ${runId} 不存在`);
  const input = CopilotRunInput.parse(run.input);
  const recordAudit = c.audit.toolRecorder(d.owner);
  const graph = compileCopilotGraph(
    {
      model: c.tracing.wrapModel(d.modelFor(run)),
      config: ports.config,
      commands: ports.commands,
      evidence: new PgEvidenceStore(d.pool),
      results: new PgResultStore(d.pool),
      breakers: d.breakers,
      emit: c.emit,
      record: async (r) => {
        c.tracing.recordTool(r);
        await recordAudit(r);
      },
    },
    { checkpointer: createFencedSaver(d.pool, lease) },
  );
  const { state, interrupt } = await runCopilot(graph, { runId, input, ...(session.resume ? { resume: session.resume } : {}), signal: c.signal });
  await c.coalescer.flush();
  c.tracing.endNode();

  if (interrupt) {
    if (!(await sessions.park(lease, interrupt))) return "LOST";
    await c.emit({ runId, type: "copilot.waiting", payload: interrupt });
    await c.coalescer.flush();
    c.log("Copilot 等待回复", { kind: interrupt.kind });
    return "PARKED";
  }
  const result = state.result;
  if (!result) throw new Error("Copilot 图结束但没有结果");
  await sessions.saveResult(runId, result);
  const durationMs = Date.now() - Date.parse(run.createdAt);
  if (!(await runs.finish(lease, "DONE", { stats: { steps: state.steps, modelRounds: state.rounds, durationMs } }))) return "LOST";
  await c.emit({ runId, type: "copilot.completed", payload: { result, durationMs } });
  await c.coalescer.flush();
  c.log("Copilot 完成", { outcome: result.outcome });
  return "DONE";
}
