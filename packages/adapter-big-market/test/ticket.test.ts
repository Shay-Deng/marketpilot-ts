import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson, issueTicket, payloadHash, signTicket } from "../src/ticket.js";

// 与 Java 侧 TicketVerifierTest.verifiesTicketSignedByTs 对拍的固定向量：改了规范化方式两边都会挂
const VECTOR_PAYLOAD = { userId: "mp_unlt", activityId: "100301", orderId: "776696283914", awardId: "101", note: "补发·测试" };
const VECTOR_HASH = "ae673fd15db11bae199024ab555df08f0b52601c2fa6163880d0d0b51820c969";
const VECTOR_TICKET =
  "eyJhcHByb3ZlciI6Iua8lOekuuWuoeaJueS6uiIsImV4cGlyZXNBdCI6IjIwOTktMDEtMDFUMDA6MDA6MDAuMDAwWiIsImlkZW1wb3RlbmN5S2V5IjoicmVpc3N1ZTo3NzY2OTYyODM5MTQ6MTAxIiwicGF5bG9hZEhhc2giOiJhZTY3M2ZkMTVkYjExYmFlMTk5MDI0YWI1NTVkZjA4ZjBiNTI2MDFjMmZhNjE2Mzg4MGQwZDBiNTE4MjBjOTY5IiwidGlja2V0SWQiOiJ0ay12ZWN0b3IiLCJ0eXBlIjoiUkVJU1NVRV9BV0FSRCJ9.k37knyRzbfydms6SVQo_iERCIQSHv0p68LIWhkN7_w8";

describe("审批票据", () => {
  it("规范化 JSON 与键顺序无关", () => {
    expect(canonicalJson({ b: "2", a: "1" })).toBe('{"a":"1","b":"2"}');
    expect(payloadHash({ b: "2", a: "1" })).toBe(payloadHash({ a: "1", b: "2" }));
  });

  it("与 Java 侧的固定向量一致", () => {
    expect(payloadHash(VECTOR_PAYLOAD)).toBe(VECTOR_HASH);
    const t = signTicket(
      { ticketId: "tk-vector", type: "REISSUE_AWARD", idempotencyKey: "reissue:776696283914:101", payloadHash: VECTOR_HASH, approver: "演示审批人", expiresAt: "2099-01-01T00:00:00.000Z" },
      "vector-secret",
    );
    expect(t).toBe(VECTOR_TICKET);
  });

  it("签发的票据绑定 payload 哈希，签名可用同一把密钥复核", () => {
    const { ticket, claims } = issueTicket({ type: "REISSUE_AWARD", idempotencyKey: "k1", payload: { orderId: "o1" }, approver: "ops" }, "s1");
    expect(claims.payloadHash).toBe(payloadHash({ orderId: "o1" }));
    const [head, sig] = ticket.split(".");
    expect(createHmac("sha256", "s1").update(head!).digest("base64url")).toBe(sig);
    expect(JSON.parse(Buffer.from(head!, "base64url").toString("utf8"))).toMatchObject({ idempotencyKey: "k1", approver: "ops" });
    expect(Date.parse(claims.expiresAt)).toBeGreaterThan(Date.now());
  });

  it("没有密钥时拒绝签发", () => {
    expect(() => issueTicket({ type: "REISSUE_AWARD", idempotencyKey: "k", payload: {}, approver: "a" }, "")).toThrow(/AGENT_TICKET_SECRET/);
  });
});
