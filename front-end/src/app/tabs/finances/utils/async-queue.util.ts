/**
 * Returns true when an HTTP/fetch error represents a transient throttling, gateway,
 * timeout, or network failure where a short backoff retry is likely to succeed.
 */
export function isTransientAsyncError(err: any): boolean {
  const status = Number(
    err?.status ??
      err?.statusCode ??
      err?.error?.statusCode ??
      err?.response?.status
  );
  if (Number.isFinite(status) && status > 0) {
    return status === 408 || status === 425 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
  }
  const msg = String(err?.message || err || '').toLowerCase();
  if (!msg) return false;
  return (
    msg.includes('503') ||
    msg.includes('502') ||
    msg.includes('504') ||
    msg.includes('429') ||
    msg.includes('service unavailable') ||
    msg.includes('too many requests') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('failed to fetch') ||
    msg.includes('network')
  );
}

export interface RetryAsyncOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  shouldRetry?: (err: any, attemptIndex: number) => boolean;
}

/**
 * Executes `fn` up to `attempts` times with bounded jittered exponential backoff.
 */
export async function retryAsync<T>(fn: () => Promise<T>, options?: RetryAsyncOptions): Promise<T> {
  const attempts = Math.max(1, Math.round(options?.attempts ?? 3));
  const baseDelayMs = Math.max(50, Math.round(options?.baseDelayMs ?? 300));
  const maxDelayMs = Math.max(baseDelayMs, Math.round(options?.maxDelayMs ?? 2500));
  let lastErr: any;

  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const canRetry =
        i < attempts - 1 &&
        (options?.shouldRetry ? options.shouldRetry(err, i) : true);
      if (!canRetry) {
        throw err;
      }
      const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, i));
      const jitter = Math.round(Math.random() * 120);
      await new Promise((resolve) => setTimeout(resolve, expDelay + jitter));
    }
  }

  throw lastErr;
}

/**
 * Runs async tasks using a worker pool bounded to `concurrency` parallel tasks.
 */
export async function runWithConcurrencyLimit<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number = 3
): Promise<T[]> {
  if (!tasks.length) return [];
  const limit = Math.max(1, Math.min(Math.round(concurrency), tasks.length));
  const results: T[] = new Array(tasks.length);
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < tasks.length) {
      const idx = nextIndex++;
      results[idx] = await tasks[idx]();
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
