// 深度健康检查：给站外巡检用（GitHub Actions 定时访问 /healthz/deep）。
// /healthz/ready 只管 gateway 自己能不能接请求；这里再查底座和模型密钥，面试官点开之前先发现"页面能开但排查跑不了"。
// 回给外面的只有每一项的好坏，不带地址、报错原文和密钥。

export interface DeepCheck {
  name: string;
  // 必需项失败才算整体不健康；备用模型这类可选项只报告
  required: boolean;
  run: () => Promise<void>;
}

export interface DeepHealth {
  ok: boolean;
  at: string;
  checks: Record<string, string>;
}

export interface DeepProbeOptions {
  // 结果缓存时间：公网谁都能访问，不能每次都去打模型接口
  ttlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

// 失败原因只分三类，不把内部报错原文带出去
export class CheckFailed extends Error {}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new CheckFailed("超时")), ms);
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      (err: unknown) => {
        clearTimeout(t);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export function createDeepProbe(checks: DeepCheck[], opts: DeepProbeOptions = {}): () => Promise<DeepHealth> {
  const ttlMs = opts.ttlMs ?? 60_000;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const now = opts.now ?? Date.now;
  let cached: { at: number; value: Promise<DeepHealth> } | null = null;

  const runAll = async (): Promise<DeepHealth> => {
    const results = await Promise.all(
      checks.map(async (c) => {
        try {
          await withTimeout(c.run(), timeoutMs);
          return [c, "ok"] as const;
        } catch (err) {
          return [c, err instanceof CheckFailed ? err.message : "不可用"] as const;
        }
      }),
    );
    return {
      ok: results.every(([c, r]) => !c.required || r === "ok"),
      at: new Date(now()).toISOString(),
      checks: Object.fromEntries(results.map(([c, r]) => [c.name, r])),
    };
  };

  return () => {
    // 并发请求共用同一次检查
    if (!cached || now() - cached.at >= ttlMs) cached = { at: now(), value: runAll() };
    return cached.value;
  };
}

// 模型密钥检查：GET /models 不消耗 Token；401/403 说明密钥失效或被轮换了
export function modelCheck(
  name: string,
  required: boolean,
  ep: { baseUrl: string; apiKey: string },
  fetchImpl: typeof fetch = fetch,
): DeepCheck {
  return {
    name,
    required,
    run: async () => {
      const res = await fetchImpl(`${ep.baseUrl}/models`, { headers: { authorization: `Bearer ${ep.apiKey}` } });
      if (res.status === 401 || res.status === 403) throw new CheckFailed("密钥无效");
      if (!res.ok) throw new CheckFailed(`HTTP ${res.status}`);
    },
  };
}

// 磁盘余量：容器里 statfs("/") 看到的是宿主机根分区（overlay 在它上面）。
// 2026-12-06 线上底座日志把 40G 盘写满过；余量低于阈值就报警，赶在写满之前处理
export function diskCheck(
  minFreeBytes: number,
  statfsImpl: (path: string) => Promise<{ bavail: number; bsize: number }>,
  path = "/",
): DeepCheck {
  return {
    name: "disk",
    required: true,
    run: async () => {
      const s = await statfsImpl(path);
      const free = s.bavail * s.bsize;
      if (free < minFreeBytes) throw new CheckFailed(`磁盘剩余 ${(free / 1024 ** 3).toFixed(1)}G`);
    },
  };
}
