// 重试（design.md §工具调用生命周期 6）：只有"瞬时错误 + 幂等工具"才由 Harness 退避重试

export interface RetryOptions {
  retries: number;
  baseDelayMs: number;
  isRetryable: (err: unknown) => boolean;
  signal?: AbortSignal;
  // 便于测试注入
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, o: RetryOptions): Promise<T> {
  const sleep = o.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= o.retries || !o.isRetryable(err) || o.signal?.aborted) throw err;
      // 指数退避：base、2base、4base……
      await sleep(o.baseDelayMs * 2 ** attempt);
    }
  }
}

// 给 promise 加超时
export class TimeoutError extends Error {
  override name = "TimeoutError";
}

export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`超时 ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    clearTimeout(timer);
  }
}
