// Internal retries for one order's transaction. Only temporary database errors are retried;
// anything else fails at once. Either way the caller answers 503, never a rejection.
import { isTemporaryDbError } from '../db/pool.ts';

export async function runWithRetries<T>(
  fn: () => Promise<T>,
  retries: number,
  onRetry?: (err: unknown, attempt: number) => void,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt > retries || !isTemporaryDbError(err)) throw err;
      onRetry?.(err, attempt);
    }
  }
}
