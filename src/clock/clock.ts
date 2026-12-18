// Virtual clock. Every component takes "now", sleeps and timeouts from here, so time rules
// behave identically at speed 1 and in compressed segments.
import type { Schedule } from '../config/schedule.ts';
import { TimeMapping } from './mapping.ts';
import type { RealTimeSource } from './real-source.ts';

export class AbortError extends Error {
  constructor(message = 'aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

export class Clock {
  readonly mapping: TimeMapping;

  constructor(
    readonly schedule: Schedule,
    readonly realStart: number,
    readonly source: RealTimeSource,
  ) {
    this.mapping = new TimeMapping(schedule, realStart);
  }

  /** Virtual epoch ms (integer). */
  now(): number {
    return Math.round(this.exactNow());
  }

  nowDate(): Date {
    return new Date(this.now());
  }

  /** Current speed (virtual ms per real ms). */
  speed(): number {
    return this.mapping.speedAtVirtual(this.exactNow());
  }

  /** Resolve once virtual time reaches `virtualTarget`. Spans segment boundaries exactly. */
  sleepUntil(virtualTarget: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new AbortError());
      let cancel: (() => void) | undefined;
      const onAbort = () => {
        cancel?.();
        reject(new AbortError());
      };
      const arm = () => {
        // Half a virtual ms of tolerance absorbs float rounding in the mapping.
        if (this.exactNow() >= virtualTarget - 0.5) {
          signal?.removeEventListener('abort', onAbort);
          return resolve();
        }
        const delay = this.mapping.toReal(virtualTarget) - this.source.now();
        cancel = this.source.schedule(Math.max(delay, 0.001), arm);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      arm();
    });
  }

  /** Sleep `virtualMs` of virtual time. */
  sleep(virtualMs: number, signal?: AbortSignal): Promise<void> {
    return this.sleepUntil(this.exactNow() + virtualMs, signal);
  }

  /** An AbortSignal that aborts after `virtualMs` of virtual time (e.g. for HTTP call timeouts). */
  timeoutSignal(virtualMs: number): AbortSignal {
    const controller = new AbortController();
    const target = this.exactNow() + virtualMs;
    let cancel: (() => void) | undefined;
    const arm = () => {
      if (this.exactNow() >= target - 0.5) {
        controller.abort(new AbortError(`virtual timeout after ${virtualMs} ms`));
        return;
      }
      cancel = this.source.schedule(Math.max(this.mapping.toReal(target) - this.source.now(), 0.001), arm);
    };
    arm();
    controller.signal.addEventListener('abort', () => cancel?.(), { once: true });
    return controller.signal;
  }

  /**
   * Run `fn` every `virtualMs` of virtual time, at fixed virtual ticks (no drift).
   * The next tick waits for `fn` to finish. Returns a stop function.
   */
  every(virtualMs: number, fn: (tickAt: number) => void | Promise<void>): () => void {
    const controller = new AbortController();
    const loop = async () => {
      let tick = this.exactNow() + virtualMs;
      while (!controller.signal.aborted) {
        try {
          await this.sleepUntil(tick, controller.signal);
        } catch {
          return;
        }
        await fn(Math.round(tick));
        tick += virtualMs;
        const now = this.exactNow();
        if (tick < now) tick += Math.ceil((now - tick) / virtualMs) * virtualMs; // skip missed ticks
      }
    };
    void loop();
    return () => controller.abort();
  }

  private exactNow(): number {
    return this.mapping.toVirtual(this.source.now());
  }
}
