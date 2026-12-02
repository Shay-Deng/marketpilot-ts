import { loadOntologyYaml, FakeReadPort } from "@marketpilot/adapter-fake";
import { MockModel } from "@marketpilot/agents-rca";
import { BreakerRegistry, type ModelGateway } from "@marketpilot/harness";
import { loadOntology } from "@marketpilot/operators";
import { generateDataset } from "@marketpilot/simulator";
import pg from "pg";
import { executeRun } from "../src/executor.js";

// 接管测试里的 worker A：每次模型调用慢 400ms，便于在中途被 SIGKILL
// 用法：tsx test/takeover-child.ts <runId> <owner>

const [runId, owner] = process.argv.slice(2) as [string, string];
const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"], max: 4 });
const inner = new MockModel();
const slow: ModelGateway = {
  async call(req) {
    await new Promise((r) => setTimeout(r, 400));
    return inner.call(req);
  },
};
const ds = generateDataset({ scenario: "F1", seed: 42, users: 200 });
const outcome = await executeRun(
  {
    pool,
    owner,
    ontology: loadOntology(loadOntologyYaml()),
    breakers: new BreakerRegistry(),
    modelFor: () => slow,
    portFor: async () => ({ port: new FakeReadPort(ds), reportedAt: ds.dataAsOf }),
    lease: { leaseMs: 3000, renewEveryMs: 1000 },
  },
  runId,
);
console.log(`child outcome ${outcome}`);
await pool.end();
