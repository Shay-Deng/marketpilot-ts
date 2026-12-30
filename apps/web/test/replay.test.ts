import { RcaReport } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { CASES, delaysOf } from "../src/replay/player";
import { api } from "../src/replay/api";
import { emptyRun, reduceRun } from "../src/run-state";

describe("排查回放的录制数据", () => {
  it.each(CASES.map((c) => [c.id, c] as const))("%s：能播到报告，报告引用的证据都在录制里", (_id, c) => {
    const v = c.rec.events.reduce(reduceRun, emptyRun());
    expect(v.status).toBe("completed");
    const report = RcaReport.parse(v.report);
    const ids = new Set(c.rec.evidence.map((e) => e.evidenceId));
    for (const e of report.evidence) expect(ids.has(e.evidenceId)).toBe(true);
    for (const t of v.steps.flatMap((s) => s.tools)) expect(t.status).not.toBe("running");
  });

  it("按录制时的间隔播放，延迟单调不减", () => {
    for (const c of CASES) {
      const d = delaysOf(c.rec.events);
      expect(d.every((x, i) => i === 0 || x >= d[i - 1]!)).toBe(true);
      expect(d.at(-1)!).toBeLessThan(20_000);
    }
  });

  it("批准之前没有审批记录，批准之后放出补发和重复提交两条", async () => {
    const id = CASES[0]!.rec.runId;
    expect(await api.approvals(id)).toEqual([]);
    expect((await api.previewAction(id, 1)).status).toBe("ACCEPTED");
    expect((await api.approveAction(id, 1)).status).toBe("DONE");
    expect((await api.approvals(id)).map((a) => a.status)).toEqual(["ACCEPTED", "DONE", "ALREADY_DONE"]);
  });
});
