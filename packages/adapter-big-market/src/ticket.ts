import { createHash, createHmac, randomUUID } from "node:crypto";

// 审批票据（design.md §命令信封；与 Java 侧 TicketVerifier 同一格式）：
//   票据 = base64url(声明 JSON，键排序) + "." + base64url(HMAC-SHA256(密钥, 前半段))
// 只有 gateway（人工审批通过时）持有密钥；worker 和模型拿不到，也就伪造不了
export interface TicketClaims {
  ticketId: string;
  type: string;
  idempotencyKey: string;
  payloadHash: string;
  approver: string;
  expiresAt: string;
}

// 键排序后的 JSON（只一层，值都是字符串），和 Java 侧 Jackson + TreeMap 的输出逐字节一致
export function canonicalJson(obj: Record<string, string>): string {
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(obj[k])}`).join(",")}}`;
}

export function payloadHash(payload: Record<string, string>): string {
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

export function signTicket(claims: TicketClaims, secret: string): string {
  if (!secret) throw new Error("没有配置 AGENT_TICKET_SECRET，不能签发审批票据");
  const head = Buffer.from(canonicalJson({ ...claims }), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(head, "utf8").digest("base64url");
  return `${head}.${sig}`;
}

export function issueTicket(
  input: { type: string; idempotencyKey: string; payload: Record<string, string>; approver: string; ttlSec?: number },
  secret: string,
): { ticket: string; claims: TicketClaims } {
  const claims: TicketClaims = {
    ticketId: `tk-${randomUUID()}`,
    type: input.type,
    idempotencyKey: input.idempotencyKey,
    payloadHash: payloadHash(input.payload),
    approver: input.approver,
    expiresAt: new Date(Date.now() + (input.ttlSec ?? 300) * 1000).toISOString(),
  };
  return { ticket: signTicket(claims, secret), claims };
}
