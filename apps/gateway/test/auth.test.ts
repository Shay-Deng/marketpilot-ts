import { describe, expect, it } from "vitest";
import { InviteAuth, parseCookies, sessionCookie } from "../src/auth.js";

describe("邀请码", () => {
  it("没配邀请码时不启用", () => {
    expect(new InviteAuth([], "s").verify(undefined)).toBe(true);
  });

  it("登录换 cookie，cookie 可校验；换 secret 后失效", () => {
    const a = new InviteAuth(["code-1", "code-2"], "secret");
    expect(a.login("nope")).toBeNull();
    const token = a.login(" code-2 ")!.token;
    expect(a.verify(token)).toBe(true);
    expect(a.verify("forged")).toBe(false);
    expect(new InviteAuth(["code-2"], "other").verify(token)).toBe(false);
  });

  it("两级权限：配了员工码后，普通邀请码是 user，员工码是 staff；角色改不了", () => {
    const a = new InviteAuth(["user-code"], "secret", ["staff-code"]);
    const u = a.login("user-code")!;
    const s = a.login("staff-code")!;
    expect(u.role).toBe("user");
    expect(s.role).toBe("staff");
    expect(a.role(u.token)).toBe("user");
    expect(a.role(s.token)).toBe("staff");
    // 把 cookie 里的角色前缀改成 staff 也没用：HMAC 对不上
    expect(a.role(u.token.replace(/^user\./, "staff."))).toBeNull();
    // 没配员工码时邀请码都按员工处理
    expect(new InviteAuth(["only"], "secret").login("only")!.role).toBe("staff");
  });

  it("cookie 解析和生成", () => {
    expect(parseCookies("a=1; mp_session=x%3Dy")).toEqual({ a: "1", mp_session: "x=y" });
    expect(sessionCookie("v", { secure: true })).toContain("HttpOnly; SameSite=Lax");
    expect(sessionCookie("v", { secure: true })).toContain("Secure");
    expect(sessionCookie("v", { secure: false })).not.toContain("Domain=");
    expect(sessionCookie("v", { secure: true, domain: "demo.example.com" })).toContain("; Domain=demo.example.com");
  });
});
