// The ONLY module allowed to read the real clock or use real timers (enforced by test/guard.test.ts).
export interface RealTimeSource {
  /** Real epoch ms. */
  now(): number;
  /** Call `fn` after `delayMs` real ms. Returns a cancel function. */
  schedule(delayMs: number, fn: () => void): () => void;
}

// setTimeout overflows above 2^31-1 ms; chain long waits.
const MAX_TIMER_MS = 2_147_483_647;

export const systemSource: RealTimeSource = {
  now: () => Date.now(),
  schedule(delayMs, fn) {
    let handle: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const target = Date.now() + Math.max(0, delayMs);
    const arm = () => {
      const remaining = target - Date.now();
      if (remaining <= 0) {
        if (!cancelled) fn();
        return;
      }
      handle = setTimeout(arm, Math.min(Math.ceil(remaining), MAX_TIMER_MS));
    };
    arm();
    return () => {
      cancelled = true;
      if (handle !== undefined) clearTimeout(handle);
    };
  },
};

/** Real wall-clock time for log lines and ledger "real" stamps. Not for business timing. */
export function realNow(): number {
  return Date.now();
}
