import type { CommandEnvelope } from "@marketpilot/contracts";
import { describe, expect, it } from "vitest";
import { InMemoryCopilotPort, stableStringify } from "../src/index.js";
import { CATALOG, goodDraft } from "./fixtures/drafts.js";

const actor = { userId: "ops", runId: "r1", stepId: "s1" };
const cmd = (type: string, payload: Record<string, string>, extra: Partial<Omit<CommandEnvelope<unknown>, "payload">> = {}): CommandEnvelope<Record<string, string>> => ({
  type,
  payload,
  idempotencyKey: `k-${type}-${stableStringify(payload).length}`,
  dryRun: false,
  approvalTicket: "tk",
  actor,
  ...extra,
});

describe("Copilot 端口（内存版，和网关同样的规则）", () => {
  it("规范化 JSON 和键顺序无关", () => {
    expect(stableStringify({ b: 1, a: [{ d: 2, c: null }] })).toBe(stableStringify({ a: [{ c: null, d: 2 }], b: 1 }));
  });

  it("新建活动：试执行不落库；带票据提交后能读回同一份草案，查找表和预期一致", async () => {
    const port = new InMemoryCopilotPort(CATALOG, { now: () => new Date("2026-11-11T01:00:00Z") });
    const prep = await port.prepareSubmit(goodDraft());
    expect(prep.payload["expectedConfigHash"]).toBe("NEW");
    expect((await port.execute(cmd(prep.type, prep.payload, { dryRun: true }))).status).toBe("ACCEPTED");
    expect(port.activities.size).toBe(0);
    // 没有票据不执行
    expect((await port.execute(cmd(prep.type, prep.payload, { approvalTicket: undefined } as never))).status).toBe("REJECTED");
    const r = await port.execute(cmd(prep.type, prep.payload));
    expect(r.status).toBe("DONE");
    expect((r.detail?.["assembly"] as { cells: Record<string, number> }).cells).toEqual(prep.expectedAssembly!.cells);
    const view = (await port.activity(prep.activityId))!;
    expect(view.draft).toEqual(goodDraft());
    expect(view.running).toBe(true);
    // 重复提交只执行一次
    expect((await port.execute(cmd(prep.type, prep.payload))).status).toBe("ALREADY_DONE");
  });

  it("运行中的活动：补库存、延期可以；版本不一致拒绝；想用新建命令覆盖已有活动被拒", async () => {
    const port = new InMemoryCopilotPort(CATALOG);
    const prep = await port.prepareSubmit(goodDraft());
    await port.execute(cmd(prep.type, prep.payload));
    const view = (await port.activity(prep.activityId))!;
    const add = await port.prepareAddStock(view, 104, 10);
    expect(add.diff[0]).toContain("50 → 60");
    expect((await port.execute(cmd(add.type, add.payload))).status).toBe("DONE");
    // 拿旧版本号再改一次：版本不一致
    const stale = await port.prepareExtendEnd(view, "2026-11-12T16:00:00Z");
    expect((await port.execute(cmd(stale.type, stale.payload))).message).toContain("版本不一致");
    const fresh = await port.prepareExtendEnd((await port.activity(prep.activityId))!, "2026-11-12T16:00:00Z");
    expect(fresh.payload["newEndAt"]).toBe("2026-11-13 00:00:00");
    expect((await port.execute(cmd(fresh.type, fresh.payload))).status).toBe("DONE");
    // 用同一批编号再提交一份（等于想改已有活动的概率表）
    const d = goodDraft();
    d.awards[0]!.rate = 0.89;
    d.awards[1]!.rate = 0.07;
    const again = { ...prep.payload, rows: prep.payload["rows"]!.replace('"award_rate":"0.9000"', '"award_rate":"0.8900"') };
    expect((await port.execute(cmd(prep.type, again, { idempotencyKey: "k-other" }))).message).toContain("已存在");
  });
});
