import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { FakeReadPort, loadOntologyYaml } from "@marketpilot/adapter-fake";
import { MockModel } from "@marketpilot/agents-rca";
import { BreakerRegistry } from "@marketpilot/harness";
import { loadOntology } from "@marketpilot/operators";
import { generateDataset } from "@marketpilot/simulator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { RunRepo } from "../src/db/runs.js";
import { executeRun } from "../src/executor.js";
import { createFencedSaver, FencedError, setupCheckpointer } from "../src/fenced-checkpointer.js";

// 接管集成测试（plan.md M5 验收）：需要 dev compose 的 Postgres；租约缩到 3 秒
// worker A 跑到一半被 SIGKILL → worker B 等租约过期后接手（fence + 1）→ DONE

const DATABASE_URL = process.env["DATABASE_URL"] ?? "postgres://mp:mp_dev_only@127.0.0.1:5432/marketpilot";
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 8 });
const runs = new RunRepo(pool);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  await migrate(pool);
  await setupCheckpointer(pool);
});
afterAll(async () => {
  await pool.end();
});

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error("等待超时");
}

describe("租约与 fence 接管", () => {
  it("A 被 SIGKILL，B 接手跑完；工具不重复执行、已 checkpoint 的节点不重跑、A 复活后写入被拒", async () => {
    const ds = generateDataset({ scenario: "F1", seed: 42, users: 200 });
    const { run } = await runs.create({ agent: "rca", idempotencyKey: `takeover-${randomUUID()}`, input: { ticketText: ds.ticketText }, datasetId: ds.datasetId });
    const runId = run.runId;

    // 启动 worker A（子进程）
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./takeover-child.ts", import.meta.url)), runId, "worker-A"], {
      env: { ...process.env, DATABASE_URL },
      stdio: "inherit",
    });
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));

    // A 进入取证循环后（已经写过 gatherBaseline 等 checkpoint）直接 SIGKILL
    await waitFor(async () => {
      const r = await pool.query("SELECT 1 FROM tool_invocation WHERE run_id = $1 AND step_id LIKE 'collect:%'", [runId]);
      return (r.rowCount ?? 0) > 0;
    }, 30_000);
    child.kill("SIGKILL");
    await exited;
    const afterKill = (await runs.get(runId))!;
    expect(afterKill.status).toBe("RUNNING");
    expect(afterKill.fence).toBe(1);

    // B：租约没过期前抢不到
    const deps = {
      pool,
      owner: "worker-B",
      ontology: loadOntology(loadOntologyYaml()),
      breakers: new BreakerRegistry(),
      modelFor: () => new MockModel(),
      portFor: async () => ({ port: new FakeReadPort(ds), reportedAt: ds.dataAsOf }),
      lease: { leaseMs: 3000, renewEveryMs: 1000 },
    };
    expect(await executeRun(deps, runId)).toBe("SKIPPED");
    const outcome = await waitFor(async () => {
      const o = await executeRun(deps, runId);
      return o === "SKIPPED" ? null : o;
    }, 10_000);
    expect(outcome).toBe("DONE");

    const final = (await runs.get(runId))!;
    expect(final.status).toBe("DONE");
    expect(final.fence).toBe(2);
    expect(final.report?.verdict).toBe("ROOT_CAUSE_FOUND");
    expect(final.report?.rootCause?.stage).toBe("S7");

    // 断言 1：每个 (run_id, step_id) 只真正执行过一次
    const inv = await pool.query<{ step_id: string; executions: number }>("SELECT step_id, executions FROM tool_invocation WHERE run_id = $1", [runId]);
    expect(inv.rows.length).toBeGreaterThan(9);
    expect(inv.rows.filter((r) => r.executions !== 1)).toEqual([]);

    // 断言 2：A 已经写过 checkpoint 的节点没有被 B 重跑
    const ev = await pool.query<{ step: string; n: string }>(
      "SELECT payload->>'step' AS step, count(*) AS n FROM run_event WHERE run_id = $1 AND type = 'step.started' GROUP BY 1",
      [runId],
    );
    const count = new Map(ev.rows.map((r) => [r.step, Number(r.n)]));
    for (const step of ["extract", "gatherBaseline", "locateBreak"]) expect([step, count.get(step)]).toEqual([step, 1]);
    // 只有一个 run.started
    const started = await pool.query("SELECT 1 FROM run_event WHERE run_id = $1 AND type = 'run.started'", [runId]);
    expect(started.rowCount).toBe(1);

    // 断言 3：A "复活"后再写 checkpoint，写入被拒
    const tuple = (await new PostgresSaver(pool).getTuple({ configurable: { thread_id: runId } }))!;
    const zombie = createFencedSaver(pool, { runId, owner: "worker-A", fence: 1 });
    await expect(zombie.put(tuple.config, tuple.checkpoint, tuple.metadata!, {})).rejects.toBeInstanceOf(FencedError);
  }, 60_000);

  it("持有租约时 fence 正确的写入成功；被接管后同一个 saver 的写入失败", async () => {
    const { run } = await runs.create({ agent: "rca", idempotencyKey: `fence-${randomUUID()}`, input: { ticketText: "x" } });
    const a = (await runs.acquireLease(run.runId, "A", 200))!;
    const saverA = createFencedSaver(pool, a);
    const cfg = { configurable: { thread_id: run.runId, checkpoint_ns: "" } };
    const cp = { v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_values: {}, channel_versions: {}, versions_seen: {} };
    await saverA.put(cfg, cp, { source: "input", step: -1, parents: {} }, {});
    await sleep(300);
    const b = (await runs.acquireLease(run.runId, "B", 5000))!;
    expect(b.fence).toBe(a.fence + 1);
    await expect(saverA.put(cfg, { ...cp, id: randomUUID() }, { source: "loop", step: 0, parents: {} }, {})).rejects.toBeInstanceOf(FencedError);
    await createFencedSaver(pool, b).put(cfg, { ...cp, id: randomUUID() }, { source: "loop", step: 0, parents: {} }, {});
  });
});
