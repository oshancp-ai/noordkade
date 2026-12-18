// Manually advanced real-time source for tests: lets a test simulate days of real time at
// speed 1 in milliseconds, exactly and deterministically.
import type { RealTimeSource } from './real-source.ts';

interface Timer {
  at: number;
  seq: number;
  fn: () => void;
  cancelled: boolean;
}

export class FakeSource implements RealTimeSource {
  private current: number;
  private seq = 0;
  private timers: Timer[] = [];

  constructor(start: number) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  schedule(delayMs: number, fn: () => void): () => void {
    const timer: Timer = { at: this.current + Math.max(0, delayMs), seq: this.seq++, fn, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  pending(): number {
    return this.timers.filter((t) => !t.cancelled).length;
  }

  /** Advance real time to `target`, firing due timers in order and letting promise chains settle. */
  async advanceTo(target: number): Promise<void> {
    for (;;) {
      await settle();
      this.timers = this.timers.filter((t) => !t.cancelled);
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.current = Math.max(this.current, next.at);
      next.fn();
    }
    this.current = Math.max(this.current, target);
    await settle();
  }

  async advanceBy(ms: number): Promise<void> {
    await this.advanceTo(this.current + ms);
  }

  /** Run until no timers remain or `limit` real ms have passed. */
  async runAll(limit = Number.MAX_SAFE_INTEGER): Promise<void> {
    await this.advanceTo(Math.min(this.current + limit, Number.MAX_SAFE_INTEGER));
  }
}

async function settle(): Promise<void> {
  // Let chained promise continuations run before the next timer fires.
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
