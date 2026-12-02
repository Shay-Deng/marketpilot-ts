import { describe, expect, it } from "vitest";
import { InviteAuth, parseCookies, sessionCookie } from "../src/auth.js";

describe("邀请码", () => {
  it("没配邀请码时不启用", () => {
    expect(new InviteAuth([], "s").verify(undefined)).toBe(true);
  });

  it("登录换 cookie，cookie 可校验；换 secret 后失效", () => {
    const a = new InviteAuth(["code-1", "code-2"], "secret");
    expect(a.login("nope")).toBeNull();
    const token = a.login(" code-2 ")!;
    expect(a.verify(token)).toBe(true);
    expect(a.verify("forged")).toBe(false);
    expect(new InviteAuth(["code-2"], "other").verify(token)).toBe(false);
  });

  it("cookie 解析和生成", () => {
    expect(parseCookies("a=1; mp_session=x%3Dy")).toEqual({ a: "1", mp_session: "x=y" });
    expect(sessionCookie("v", { secure: true })).toContain("HttpOnly; SameSite=Lax");
    expect(sessionCookie("v", { secure: true })).toContain("Secure");
  });
});
