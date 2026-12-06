import { createHmac, timingSafeEqual } from "node:crypto";

// 邀请码登录（plan.md M8 演示防护）：输入邀请码换一个 HttpOnly cookie。
// cookie 值 = HMAC(secret, 邀请码)，服务端不存会话；换邀请码或换 secret 即全部失效。
// EventSource 不能带自定义请求头，所以用 cookie 而不是 Authorization

export const SESSION_COOKIE = "mp_session";

// 两级权限：
//   user  普通邀请码：只能进底座抽奖页（提交反馈、看给用户的答复），看不到排查过程
//   staff 员工码：客服 / 运营，能进 Agent 排查台、运营后台、监控，审批补发
// 没配员工码时，邀请码都按员工处理（兼容只配了一种码的部署）；一个码都没配就不启用登录（本地开发，按员工处理）
export type Role = "user" | "staff";

export class InviteAuth {
  private readonly codes: { code: string; role: Role }[];
  private readonly secret: string;
  constructor(
    inviteCodes: string[],
    secret: string,
    staffCodes: string[] = [],
  ) {
    const staff = staffCodes.filter(Boolean);
    const invite = inviteCodes.filter(Boolean);
    this.codes = [
      ...staff.map((code) => ({ code, role: "staff" as const })),
      ...invite.map((code) => ({
        code,
        role: staff.length ? ("user" as const) : ("staff" as const),
      })),
    ];
    this.secret = secret;
  }

  get enabled(): boolean {
    return this.codes.length > 0;
  }

  // cookie 值 = 角色 + "." + HMAC(secret, 角色:邀请码)；角色写在明文里只为了好读，真伪靠 HMAC
  private sign(role: Role, code: string): string {
    return `${role}.${createHmac("sha256", this.secret).update(`invite:${role}:${code}`).digest("base64url")}`;
  }

  // 返回 cookie 值和角色；邀请码不对返回 null
  login(code: string): { token: string; role: Role } | null {
    const c = code.trim();
    const hit = this.codes.find((x) => x.code === c);
    return hit
      ? { token: this.sign(hit.role, hit.code), role: hit.role }
      : null;
  }

  // 返回登录角色；没登录或 cookie 不对返回 null
  role(token: string | undefined): Role | null {
    if (!this.enabled) return "staff";
    if (!token) return null;
    const got = Buffer.from(token);
    for (const c of this.codes) {
      const want = Buffer.from(this.sign(c.role, c.code));
      if (want.length === got.length && timingSafeEqual(want, got))
        return c.role;
    }
    return null;
  }

  verify(token: string | undefined): boolean {
    return this.role(token) !== null;
  }
}

export function parseCookies(
  header: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0)
      out[part.slice(0, i).trim()] = decodeURIComponent(
        part.slice(i + 1).trim(),
      );
  }
  return out;
}

// domain：配了就写 Domain 属性，让底座的抽奖页、运营后台、监控这些子域名共用同一次登录
export function sessionCookie(
  value: string,
  opts: { secure: boolean; maxAgeSec?: number; domain?: string },
): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${opts.maxAgeSec ?? 7 * 24 * 3600}`,
  ];
  if (opts.domain) parts.push(`Domain=${opts.domain}`);
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}
