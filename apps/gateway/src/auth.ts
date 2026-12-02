import { createHmac, timingSafeEqual } from "node:crypto";

// 邀请码登录（plan.md M8 演示防护）：输入邀请码换一个 HttpOnly cookie。
// cookie 值 = HMAC(secret, 邀请码)，服务端不存会话；换邀请码或换 secret 即全部失效。
// EventSource 不能带自定义请求头，所以用 cookie 而不是 Authorization

export const SESSION_COOKIE = "mp_session";

export class InviteAuth {
  private readonly codes: string[];
  private readonly secret: string;
  constructor(codes: string[], secret: string) {
    this.codes = codes.filter(Boolean);
    this.secret = secret;
  }

  // 没配邀请码就不启用（本地开发）
  get enabled(): boolean {
    return this.codes.length > 0;
  }

  private sign(code: string): string {
    return createHmac("sha256", this.secret).update(`invite:${code}`).digest("base64url");
  }

  // 返回 cookie 值；邀请码不对返回 null
  login(code: string): string | null {
    const c = code.trim();
    return this.codes.includes(c) ? this.sign(c) : null;
  }

  verify(token: string | undefined): boolean {
    if (!this.enabled) return true;
    if (!token) return false;
    const got = Buffer.from(token);
    return this.codes.some((c) => {
      const want = Buffer.from(this.sign(c));
      return want.length === got.length && timingSafeEqual(want, got);
    });
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(value: string, opts: { secure: boolean; maxAgeSec?: number }): string {
  const parts = [`${SESSION_COOKIE}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${opts.maxAgeSec ?? 7 * 24 * 3600}`];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}
