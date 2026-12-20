// Circuit breaker, one per relay replica (in memory). Opens when the warehouse fails far above
// its normal 10% (failure ratio over a window) or on consecutive timeouts. While open, nothing
// is sent; after CIRCUIT_OPEN_MS it is half-open and lets ONE probe through at a time. A probe
// that succeeds closes it (and DELAYED orders become due at once); one that fails reopens it.
// 429 is not a warehouse failure: it is ignored here (our budget is wrong, not the warehouse).
// Pure: time is passed in.
import type { RelayConfig } from '../config/index.ts';

export type CallClass = 'success' | 'rejected' | 'unavailable' | 'timeout' | 'too-many';
export type CircuitState = 'closed' | 'open' | 'half-open';

type Settings = Pick<RelayConfig, 'circuitWindow' | 'circuitMinCalls' | 'circuitFailureRatio' | 'circuitConsecutiveTimeouts' | 'circuitOpenMs'>;

export interface Transition {
  from: CircuitState;
  to: CircuitState;
  at: number;
  reason: string;
}

export class Circuit {
  private window: boolean[] = []; // true = failure
  private consecutiveTimeouts = 0;
  private openedAt = 0;
  private probing = false;
  private current: CircuitState = 'closed';

  constructor(
    private readonly s: Settings,
    private readonly onChange: (t: Transition) => void = () => {},
  ) {}

  state(now: number): CircuitState {
    if (this.current === 'open' && now - this.openedAt >= this.s.circuitOpenMs) this.move('half-open', now, 'open period over');
    return this.current;
  }

  /** May a slot send a call now? In half-open, only one probe at a time is allowed. */
  tryAcquire(now: number): { allowed: boolean; probe: boolean } {
    const st = this.state(now);
    if (st === 'closed') return { allowed: true, probe: false };
    if (st === 'half-open' && !this.probing) {
      this.probing = true;
      return { allowed: true, probe: true };
    }
    return { allowed: false, probe: false };
  }

  /** When an open circuit turns half-open (null unless open). */
  nextProbeAt(): number | null {
    return this.current === 'open' ? this.openedAt + this.s.circuitOpenMs : null;
  }

  /** A probe slot that ended without making a call (nothing was due) gives the probe back. */
  releaseProbe(): void {
    this.probing = false;
  }

  record(result: CallClass, now: number, probe: boolean): void {
    if (result === 'too-many') {
      if (probe) this.probing = false;
      return;
    }
    const failure = result === 'unavailable' || result === 'timeout';
    if (probe) {
      this.probing = false;
      if (failure) this.open(now, `probe failed (${result})`);
      else this.close(now);
      return;
    }
    if (this.current !== 'closed') return; // late answers from before the circuit opened
    this.window.push(failure);
    if (this.window.length > this.s.circuitWindow) this.window.shift();
    this.consecutiveTimeouts = result === 'timeout' ? this.consecutiveTimeouts + 1 : 0;
    const failures = this.window.filter(Boolean).length;
    if (this.consecutiveTimeouts >= this.s.circuitConsecutiveTimeouts) {
      this.open(now, `${this.consecutiveTimeouts} consecutive timeouts`);
    } else if (this.window.length >= this.s.circuitMinCalls && failures / this.window.length >= this.s.circuitFailureRatio) {
      this.open(now, `${failures} of the last ${this.window.length} calls failed`);
    }
  }

  private open(now: number, reason: string): void {
    this.openedAt = now;
    this.move('open', now, reason);
  }

  private close(now: number): void {
    this.window = [];
    this.consecutiveTimeouts = 0;
    this.move('closed', now, 'probe succeeded');
  }

  private move(to: CircuitState, at: number, reason: string): void {
    if (this.current === to) return;
    const from = this.current;
    this.current = to;
    this.onChange({ from, to, at, reason });
  }
}
