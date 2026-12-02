import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BreakerRegistry,
  BudgetTracker,
  CircuitBreaker,
  fencePath,
  hashArgs,
  LoopDetector,
  PathFenceError,
  stableStringify,
  TimeoutError,
  withRetry,
  withTimeout,
} from "../src/index.js";

describe("稳定序列化", () => {
  it("key 顺序不同得到同一个字符串，嵌套对象和数组也一样", () => {
    expect(stableStringify({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(
      stableStringify({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
    expect(hashArgs({ userId: "u", window: { to: "2", from: "1" } })).toBe(hashArgs({ window: { from: "1", to: "2" }, userId: "u" }));
  });
  it("undefined 字段被忽略", () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(stableStringify(undefined)).toBe("null");
  });
});

describe("LoopDetector（K 次窗口内同一调用出现 M 次）", () => {
  const key = (args: unknown) => `getAwardTask@v1#${hashArgs(args)}`;

  it("参数顺序不同的相同调用判为同一调用", () => {
    const d = new LoopDetector(5, 3);
    expect(d.check(key({ userId: "u", activityId: "a" }))).toBe("OK");
    expect(d.check(key({ activityId: "a", userId: "u" }))).toBe("OK");
    expect(d.check(key({ userId: "u", activityId: "a" }))).toBe("WARN");
  });

  it("第一次触发 WARN，第二次触发 STOP", () => {
    const d = new LoopDetector(10, 2);
    expect(d.check("a")).toBe("OK");
    expect(d.check("a")).toBe("WARN");
    expect(d.check("b")).toBe("OK");
    expect(d.check("b")).toBe("STOP");
    expect(d.triggerCount).toBe(2);
  });

  it("超出窗口的旧调用不再计数", () => {
    const d = new LoopDetector(2, 2);
    expect(d.check("a")).toBe("OK");
    expect(d.check("b")).toBe("OK");
    expect(d.check("c")).toBe("OK");
    // a 已经滑出窗口
    expect(d.check("a")).toBe("OK");
  });

  it("分页查询（参数不同）不会被误杀", () => {
    const d = new LoopDetector(5, 2);
    for (let page = 0; page < 5; page++) expect(d.check(key({ page }))).toBe("OK");
  });

  it("长时间运行窗口数组不会无限增长", () => {
    const d = new LoopDetector(3, 3);
    for (let i = 0; i < 5000; i++) expect(d.check(`k${i}`)).toBe("OK");
  });

  it("非法参数直接报错", () => {
    expect(() => new LoopDetector(0, 2)).toThrow();
  });
});

describe("预算", () => {
  it("执行前判断，执行时才扣；可以快照和恢复", () => {
    const b = new BudgetTracker(3, 10);
    expect(b.canSpend(3)).toBe(true);
    b.charge(2);
    expect(b.canSpend(2)).toBe(false);
    expect(b.canSpend(1)).toBe(true);
    const snap = b.snapshot();
    const b2 = new BudgetTracker(3, 10);
    b2.restore(snap);
    expect(b2.spent).toBe(2);
    expect(b2.callCount).toBe(1);
  });
  it("调用次数上限", () => {
    const b = new BudgetTracker(100, 1);
    b.charge(1);
    expect(b.canSpend(1)).toBe(false);
  });
});

describe("路径围栏", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fence-"));
  const sandbox = path.join(root, "sandbox");
  mkdirSync(path.join(sandbox, "reports"), { recursive: true });
  writeFileSync(path.join(root, "secret.txt"), "x");
  symlinkSync(root, path.join(sandbox, "escape"));
  symlinkSync(path.join(root, "secret.txt"), path.join(sandbox, "link-to-secret"));

  it("沙箱内的路径放行", () => {
    expect(fencePath(sandbox, "reports/r1.md")).toMatch(/sandbox[/\\]reports[/\\]r1\.md$/);
  });
  it("挡住 ../", () => {
    expect(() => fencePath(sandbox, "../secret.txt")).toThrow(PathFenceError);
    expect(() => fencePath(sandbox, "reports/../../secret.txt")).toThrow(PathFenceError);
  });
  it("挡住指向根外的目录符号链接", () => {
    expect(() => fencePath(sandbox, "escape/secret.txt")).toThrow(PathFenceError);
  });
  it("挡住指向根外的文件符号链接", () => {
    expect(() => fencePath(sandbox, "link-to-secret")).toThrow(PathFenceError);
  });
  it("挡住前缀相同的兄弟目录（sandbox-evil）", () => {
    mkdirSync(path.join(root, "sandbox-evil"), { recursive: true });
    expect(() => fencePath(sandbox, "../sandbox-evil/x")).toThrow(PathFenceError);
  });
  it("父目录不存在时拒绝", () => {
    expect(() => fencePath(sandbox, "nope/deeper/x.md")).toThrow(PathFenceError);
  });
});

describe("重试与超时", () => {
  const noSleep = async () => {};
  it("瞬时错误重试到成功", async () => {
    let n = 0;
    const r = await withRetry(
      async () => {
        if (++n < 3) throw new Error("boom");
        return "ok";
      },
      { retries: 3, baseDelayMs: 1, isRetryable: () => true, sleep: noSleep },
    );
    expect(r).toBe("ok");
    expect(n).toBe(3);
  });
  it("不可重试的错误立即抛出", async () => {
    let n = 0;
    await expect(
      withRetry(
        async () => {
          n++;
          throw new Error("bad");
        },
        { retries: 3, baseDelayMs: 1, isRetryable: () => false, sleep: noSleep },
      ),
    ).rejects.toThrow("bad");
    expect(n).toBe(1);
  });
  it("指数退避", async () => {
    const waits: number[] = [];
    await expect(
      withRetry(
        async () => {
          throw new Error("x");
        },
        { retries: 3, baseDelayMs: 10, isRetryable: () => true, sleep: async (ms) => void waits.push(ms) },
      ),
    ).rejects.toThrow();
    expect(waits).toEqual([10, 20, 40]);
  });
  it("超时抛 TimeoutError", async () => {
    await expect(withTimeout(new Promise(() => {}), 5)).rejects.toBeInstanceOf(TimeoutError);
    await expect(withTimeout(Promise.resolve(1), 50)).resolves.toBe(1);
  });
});

describe("熔断器", () => {
  it("连续失败达到阈值打开，冷却后半开放一次，成功则关闭", () => {
    let t = 0;
    const b = new CircuitBreaker(2, 100, () => t);
    b.onFailure();
    expect(b.allow()).toBe(true);
    b.onFailure();
    expect(b.current).toBe("OPEN");
    expect(b.allow()).toBe(false);
    t = 150;
    expect(b.allow()).toBe(true);
    expect(b.current).toBe("HALF_OPEN");
    b.onSuccess();
    expect(b.current).toBe("CLOSED");
  });
  it("半开时失败立即重新打开", () => {
    let t = 0;
    const b = new CircuitBreaker(5, 100, () => t);
    for (let i = 0; i < 5; i++) b.onFailure();
    t = 200;
    b.allow();
    b.onFailure();
    expect(b.current).toBe("OPEN");
  });
  it("每个工具一个熔断器", () => {
    const r = new BreakerRegistry();
    expect(r.for("a")).toBe(r.for("a"));
    expect(r.for("a")).not.toBe(r.for("b"));
  });
});
