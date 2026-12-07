import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentAdapterClient } from "../src/client.js";
import { BigMarketAcquisitionPort, BigMarketRiskSignalPort } from "../src/risk/port.js";

// 返回值取自本地 agent-adapter 跑 R1 剧本后的真实响应（数据是行为模拟器造的）
const CHANGES = {
  changes: [
    {
      seq: 16,
      subjectType: "DEVICE",
      subjectValue: "dv_k2_u1go",
      scene: "MARKETING",
      op: "UPSERT",
      riskLevel: "HIGH",
      riskLabels: ["DEVICE.GROUP_CONTROL", "GANG.MEMBER"],
      gangId: "GU1GO",
      status: "ACTIVE",
      expireAt: "2027-01-06T01:02:29.430Z",
      version: 1,
      changedAt: "2026-12-07T01:02:40.978Z",
    },
    {
      seq: 17,
      subjectType: "ACCOUNT",
      subjectValue: "r1_u1go_g01",
      scene: "MARKETING",
      op: "REVOKE",
      riskLevel: "HIGH",
      riskLabels: ["GANG.MEMBER"],
      gangId: "GU1GO",
      status: "REVOKED",
      expireAt: null,
      version: 2,
      changedAt: "2026-12-07T01:02:40.980Z",
    },
  ],
  nextSeq: 17,
  latestSeq: 18,
  dataAsOf: "2026-12-07T01:02:45.999Z",
};

const PROFILE = {
  subjectType: "ACCOUNT",
  subjectValue: "r1_u1go_g01",
  scene: "MARKETING",
  riskScore: 92,
  riskLevel: "HIGH",
  suggestion: "REJECT",
  riskLabels: ["GANG.MEMBER", "DEVICE.GROUP_CONTROL", "ACCOUNT.SMS_PLATFORM"],
  hitReasons: [{ code: "GANG_LINK", desc: "与团伙 GU1GO 的已识别账号共用设备", weight: 45, evidence: { gangId: "GU1GO", deviceId: "dv_k1_u1go" } }],
  gangId: "GU1GO",
  gangSize: 14,
  source: "MODEL",
  strategyVersion: "mkt-model-v3.2",
  firstHitAt: "2026-12-07T01:02:40.923Z",
  lastHitAt: "2026-12-07T01:02:40.923Z",
  expireAt: "2027-01-06T01:02:29.430Z",
  status: "ACTIVE",
  version: 1,
  updatedAt: "2026-12-07T01:02:40.928Z",
};

const client = new AgentAdapterClient({ baseUrl: "http://adapter.test", token: "tk" });

function mockFetch(...bodies: Array<[number, unknown]>) {
  const fn = vi.fn();
  for (const [status, body] of bodies) fn.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

function url(fn: ReturnType<typeof vi.fn>, i = 0): string {
  return (fn.mock.calls[i] as unknown as [string])[0];
}

afterEach(() => vi.unstubAllGlobals());

describe("风控中台端口（从中台系统中读取风控结果）", () => {
  const port = new BigMarketRiskSignalPort(client);

  it("按 seq 增量拉变更，撤销也是一条变更，limit 封顶 500", async () => {
    const fn = mockFetch([200, CHANGES]);
    const page = await port.listChanges(15, 9999);
    expect(url(fn)).toBe("http://adapter.test/agent/v1/risk-platform/changes?sinceSeq=15&limit=500");
    expect(page.changes.map((c) => c.op)).toEqual(["UPSERT", "REVOKE"]);
    expect(page.nextSeq).toBe(17);
  });

  it("sinceSeq 不合法直接拒绝，不发请求", async () => {
    const fn = mockFetch();
    await expect(port.listChanges(-1)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    expect(fn).not.toHaveBeenCalled();
  });

  it("查画像默认营销场景；没有画像是 NOT_FOUND", async () => {
    const fn = mockFetch([200, PROFILE], [404, { code: "NOT_FOUND", message: "中台没有这个主体在 MARKETING 场景的画像" }]);
    const p = await port.getProfile("ACCOUNT", "r1_u1go_g01");
    expect(p.riskLevel).toBe("HIGH");
    expect(url(fn)).toContain("subjectType=ACCOUNT&subjectValue=r1_u1go_g01&scene=MARKETING");
    await expect(port.getProfile("ACCOUNT", "nobody")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("返回值不合契约（比如标签不是两级编码）按瞬时错误处理", async () => {
    mockFetch([200, { ...PROFILE, riskLabels: ["gang member"] }]);
    await expect(port.getProfile("ACCOUNT", "r1_u1go_g01")).rejects.toMatchObject({ code: "TRANSIENT" });
  });

  it("团伙编号做 URL 编码", async () => {
    const fn = mockFetch([
      200,
      { gangId: "G/1", mainLabels: ["DEVICE.GROUP_CONTROL"], size: 14, sharedDevices: 3, ipSegments: 2, addresses: 1, firstSeenAt: "2026-10-28T01:02:29.430Z", lastActiveAt: "2026-12-07T01:02:40.985Z", status: "ACTIVE" },
    ]);
    const g = await port.getGang("G/1");
    expect(g.size).toBe(14);
    expect(url(fn)).toBe("http://adapter.test/agent/v1/risk-platform/gangs/G%2F1");
  });
});

describe("增长系统端口（拉新计划、注册归因）", () => {
  const port = new BigMarketAcquisitionPort(client);

  it("按活动和时间窗查计划", async () => {
    const fn = mockFetch([
      200,
      [{ planId: "Pnox4", channelCode: "DTnox4", promoter: "地推团队 A 组", region: "杭州西湖区", activityId: "100301", windowStart: "2026-12-06T21:02:53.564Z", windowEnd: "2026-12-07T05:02:53.564Z", expectedSize: 40, owner: "渠道运营（计划负责人）", status: "ACTIVE" }],
    ]);
    const plans = await port.listPlans({ activityId: "100301", from: "2026-12-06T00:00:00Z", to: "2026-12-08T00:00:00Z" });
    expect(plans[0]?.expectedSize).toBe(40);
    expect(url(fn)).toContain("/agent/v1/acquisition/plans?from=2026-12-06T00%3A00%3A00Z&to=2026-12-08T00%3A00%3A00Z&activityId=100301");
  });

  it("注册归因：空列表不发请求，超过 500 个拒绝", async () => {
    const fn = mockFetch(
      [200, [{ userId: "u1", registeredAt: "2026-12-06T23:32:29.430Z", channelCode: null, planId: null, promoter: null, region: "深圳宝安区", deviceId: "dv_k1", deviceModel: "Redmi Note 12", ipSegment: "10.23.27.0/24", phoneKind: "SMS_PLATFORM", addressKey: "addr_k", addressVariant: 0, activeDays7d: 0 }]],
    );
    expect(await port.getRegistrations([])).toEqual([]);
    await expect(port.getRegistrations(Array.from({ length: 501 }, (_, i) => `u${i}`))).rejects.toMatchObject({ code: "INVALID_ARGS" });
    const regs = await port.getRegistrations(["u1"]);
    expect(regs[0]?.phoneKind).toBe("SMS_PLATFORM");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
