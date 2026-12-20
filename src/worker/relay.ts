// The outbox relay of one replica: WORKER_CONCURRENCY slots, each claiming one due order at a
// time and calling the warehouse with that order's number. All slots share one circuit breaker.
// Budget: replicas x concurrency calls in flight at most (16 <= 20; ADR 8).
// Idle slots sleep until the next row is due; intake's NOTIFY (on commit) wakes them early.
import pg from 'pg';
import type { Clock } from '../clock/index.ts';
import type { RelayConfig } from '../config/index.ts';
import type { Pool } from '../db/pool.ts';
import { nextAttemptDelay } from './backoff.ts';
import { Circuit, type Transition } from './circuit.ts';
import { claimNext, makeDelayedDue, nextDueAt, recordFailed, recordFulfilled, recordRetry, type Claimed } from './store.ts';
import { classOf, outcomeLabel, sendOrder, type CallResult } from './warehouse-client.ts';

export interface RelayLog {
  info: (o: object, m: string) => void;
  warn: (o: object, m: string) => void;
  error: (o: object, m: string) => void;
}

export interface RelayDeps {
  pool: Pool;
  clock: Clock;
  cfg: RelayConfig;
  warehouseUrl: string;
  log: RelayLog;
  /** Connection string for LISTEN outbox_due; without it, slots fall back to polling. */
  listenUrl?: string;
  random?: () => number;
  /** Seen by tests: every warehouse answer. */
  onCall?: (orderNo: string, result: CallResult) => void;
}

export class Relay {
  readonly circuit: Circuit;
  private stopped = false;
  private readonly stopCtl = new AbortController();
  private wakeCtl = new AbortController();
  private slots: Promise<void>[] = [];
  private listener: pg.Client | null = null;
  private readonly random: () => number;

  constructor(private readonly d: RelayDeps) {
    this.random = d.random ?? Math.random;
    this.circuit = new Circuit(d.cfg, (t) => this.onCircuit(t));
  }

  async start(): Promise<void> {
    if (this.d.listenUrl) await this.listen(this.d.listenUrl);
    for (let i = 0; i < this.d.cfg.concurrency; i++) this.slots.push(this.slot(i));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopCtl.abort();
    await Promise.all(this.slots);
    await this.listener?.end().catch(() => undefined);
  }

  /** Wake every idle slot (new work, circuit closed). */
  wakeAll(): void {
    const old = this.wakeCtl;
    this.wakeCtl = new AbortController();
    old.abort();
  }

  private async listen(url: string): Promise<void> {
    const client = new pg.Client({ connectionString: url });
    client.on('notification', () => this.wakeAll());
    client.on('error', (err) => {
      this.d.log.warn({ err }, 'LISTEN connection failed; idle slots fall back to polling');
      this.listener = null;
    });
    await client.connect();
    await client.query('LISTEN outbox_due');
    this.listener = client;
  }

  /** Idle wait in virtual time, never shorter than idleMinRealMs of real time at this speed. */
  private fallbackMs(): number {
    return Math.max(this.d.cfg.idlePollMs, this.d.clock.speed() * this.d.cfg.idleMinRealMs);
  }

  private async idle(virtualMs: number, wakeable = true): Promise<void> {
    if (this.stopped) return;
    const signal = wakeable ? AbortSignal.any([this.stopCtl.signal, this.wakeCtl.signal]) : this.stopCtl.signal;
    try {
      await this.d.clock.sleep(Math.max(0, virtualMs), signal);
    } catch {
      // woken or stopped
    }
  }

  private async slot(index: number): Promise<void> {
    while (!this.stopped) {
      try {
        await this.step();
      } catch (err) {
        this.d.log.error({ err, slot: index }, 'relay slot error; retrying after a pause');
        await this.idle(this.fallbackMs(), false);
      }
    }
  }

  private async step(): Promise<void> {
    const { clock, cfg, pool } = this.d;
    const now = clock.now();
    const gate = this.circuit.tryAcquire(now);
    if (!gate.allowed) {
      const probeAt = this.circuit.nextProbeAt();
      await this.idle(probeAt === null ? this.fallbackMs() : Math.min(probeAt - now, this.fallbackMs()));
      return;
    }
    let job: Claimed | null;
    try {
      job = await claimNext(pool, now, cfg.workerId, cfg.leaseMs);
    } catch (err) {
      if (gate.probe) this.circuit.releaseProbe();
      throw err;
    }
    if (!job) {
      if (gate.probe) this.circuit.releaseProbe();
      const due = await nextDueAt(pool, clock.now());
      const wait = due === null ? this.fallbackMs() : Math.min(due - clock.now(), this.fallbackMs());
      await this.idle(wait);
      return;
    }

    const log = { orderNo: job.orderNo, clientKey: job.clientKey, clientRef: job.clientRef, attempt: job.attempts, probe: gate.probe || undefined };
    const result = await sendOrder(this.d.warehouseUrl, { orderNo: job.orderNo, retailerId: job.retailerId, lines: job.lines }, clock, cfg.callTimeoutMs, this.stopCtl.signal);
    if (this.stopped) return; // shutting down: the lease expires and another slot retries
    const at = clock.now();
    this.circuit.record(classOf(result), at, gate.probe);
    this.d.onCall?.(job.orderNo, result);
    const outcome = outcomeLabel(result);

    switch (result.kind) {
      case 'success':
        await recordFulfilled(pool, job.orderNo, at, outcome);
        this.d.log.info({ ...log, outcome }, 'order fulfilled');
        return;
      case 'rejected':
        await recordFailed(pool, job.orderNo, at, result.code, result.text);
        this.d.log.info({ ...log, outcome, failureCode: result.code }, 'order failed: rejected by the warehouse');
        return;
      case 'too-many': {
        // Our budget is wrong: not a warehouse failure. Wait as asked, keep the order due after it.
        await recordRetry(pool, job.orderNo, cfg.workerId, at, result.retryAfterMs, outcome);
        this.d.log.warn({ ...log, outcome, retryAfterMs: result.retryAfterMs }, 'warehouse answered 429: concurrency budget too high');
        await this.idle(result.retryAfterMs, false);
        return;
      }
      case 'unavailable':
      case 'timeout': {
        const delay = nextAttemptDelay(job.attempts, job.delayed, cfg, this.random);
        const owned = await recordRetry(pool, job.orderNo, cfg.workerId, at, delay, outcome);
        this.d.log.info({ ...log, outcome, retryInMs: delay, leaseLost: !owned || undefined }, 'warehouse call failed; will retry with the same order number');
        return;
      }
    }
  }

  private onCircuit(t: Transition): void {
    const level = t.to === 'open' ? 'warn' : 'info';
    this.d.log[level]({ circuit: t.to, from: t.from, reason: t.reason, workerId: this.d.cfg.workerId }, `circuit ${t.to}`);
    if (t.to === 'closed') {
      // The warehouse answers again: DELAYED orders are due now (within the budget).
      makeDelayedDue(this.d.pool, t.at)
        .then((n) => {
          this.d.log.info({ due: n }, 'circuit closed: DELAYED orders made due now');
          this.wakeAll();
        })
        .catch((err: unknown) => this.d.log.error({ err }, 'could not make DELAYED orders due'));
    } else if (t.to === 'half-open') {
      this.wakeAll();
    }
  }
}
