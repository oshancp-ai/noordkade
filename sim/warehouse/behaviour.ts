// How the simulated warehouse misbehaves: random faults per call and the outage window.
import type { WarehouseConfig } from '../../src/config/index.ts';
import type { Clock } from '../../src/clock/index.ts';
import type { Rng } from '../random.ts';
import type { WarehouseState } from './state.ts';

export type Fault =
  | { kind: 'none' }
  | { kind: 'unavailable' } // quick 503, never recorded
  | { kind: 'hang'; recordAfterMs: number | null }; // no response; records after recordAfterMs, or never

/**
 * ~failureRate of calls fail: timeoutShare of those hang (A2), the rest are quick 503s.
 * A hang records with probability timeoutRecordedShare (A3), at a moment drawn between the
 * normal latency and the hang's end, so some record before our retry arrives and some after.
 */
export function drawFault(rng: Rng, cfg: WarehouseConfig): Fault {
  if (rng() >= cfg.failureRate) return { kind: 'none' };
  if (rng() >= cfg.timeoutShare) return { kind: 'unavailable' };
  const records = rng() < cfg.timeoutRecordedShare;
  const span = Math.max(cfg.hangMs - cfg.latencyMs, 0);
  return { kind: 'hang', recordAfterMs: records ? cfg.latencyMs + rng() * span : null };
}

/** The outage: the scheduled window (A1) plus admin start/stop for live demos. */
export class Outage {
  private forcedOn = false;
  private suppressedUntil = -Infinity;
  private readonly scheduledFrom: number;
  private readonly scheduledTo: number;

  constructor(
    private readonly clock: Clock,
    cfg: WarehouseConfig,
    private readonly state: WarehouseState,
  ) {
    this.scheduledFrom = cfg.outageStart;
    this.scheduledTo = cfg.outageStart + cfg.outageMinutes * 60_000;
  }

  isActive(at = this.clock.now()): boolean {
    if (this.forcedOn) return true;
    return at >= this.scheduledFrom && at < this.scheduledTo && at >= this.suppressedUntil;
  }

  start(): void {
    const was = this.isActive();
    this.forcedOn = true;
    if (!was) this.state.noteOutage({ at: this.clock.now(), active: true, cause: 'admin' });
  }

  stop(): void {
    const was = this.isActive();
    this.forcedOn = false;
    const now = this.clock.now();
    if (now >= this.scheduledFrom && now < this.scheduledTo) this.suppressedUntil = this.scheduledTo;
    if (was) this.state.noteOutage({ at: now, active: false, cause: 'admin' });
  }

  /** Journal the scheduled transitions as they happen. Returns a stop function. */
  watch(): () => void {
    const controller = new AbortController();
    const run = async () => {
      if (this.scheduledTo <= this.scheduledFrom) return;
      try {
        if (this.clock.now() < this.scheduledFrom) {
          await this.clock.sleepUntil(this.scheduledFrom, controller.signal);
          if (this.isActive()) this.state.noteOutage({ at: this.clock.now(), active: true, cause: 'schedule' });
        }
        if (this.clock.now() < this.scheduledTo) {
          await this.clock.sleepUntil(this.scheduledTo, controller.signal);
          if (!this.forcedOn && this.suppressedUntil < this.scheduledTo) {
            this.state.noteOutage({ at: this.clock.now(), active: false, cause: 'schedule' });
          }
        }
      } catch {
        // stopped
      }
    };
    void run();
    return () => controller.abort();
  }
}
