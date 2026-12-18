import { loadConfig, type ClientBehaviourConfig, type LoadProfileConfig } from '../../src/config/index.ts';
import { loadSchedule, parseSchedule, type Schedule } from '../../src/config/schedule.ts';
import { Clock, FakeSource } from '../../src/clock/index.ts';
import type { ClientContext } from '../../tools/loadgen/clients/common.ts';
import { MemoryLedger, type LedgerAttempt, type LedgerEntry } from '../../tools/loadgen/ledger.ts';
import type { PlannedOrder } from '../../tools/loadgen/plan.ts';
import type { BatchRequest, IntakeTransport, RawResponse, SingleOrderRequest } from '../../tools/loadgen/transport.ts';

export const REAL_START = 7_000_000;
export const config = loadConfig({});

export type Reply = RawResponse | 'hang';

export interface StubCall {
  kind: 'order' | 'batch' | 'get';
  at: number; // virtual
  req: SingleOrderRequest | BatchRequest | string;
  clientRef?: string;
}

/** Programmable intake. 'hang' never answers (the client's timeout ends the call). */
export class StubTransport implements IntakeTransport {
  readonly calls: StubCall[] = [];
  onOrder: (req: SingleOrderRequest, clientRef: string, n: number) => Reply = () => ({ status: 202, body: { orderNo: 'N-1', state: 'ACCEPTED' } });
  onBatch: (req: BatchRequest, n: number) => Reply = (req) => ({
    status: 200,
    body: { results: req.orders.map((o, i) => ({ poNumber: o.poNumber, outcome: 'accepted', orderNo: `N-B${i}`, state: 'ACCEPTED' })) },
  });
  onGet: (orderNo: string, n: number) => Reply = (orderNo) => ({ status: 200, body: { orderNo, state: 'FULFILLED' } });

  constructor(private readonly clock: Clock) {}

  submitOrder(req: SingleOrderRequest, clientRef: string, signal: AbortSignal) {
    this.calls.push({ kind: 'order', at: this.clock.now(), req, clientRef });
    return this.answer(this.onOrder(req, clientRef, this.count('order')), signal);
  }

  submitBatch(req: BatchRequest, signal: AbortSignal) {
    this.calls.push({ kind: 'batch', at: this.clock.now(), req });
    return this.answer(this.onBatch(req, this.count('batch')), signal);
  }

  getOrder(orderNo: string, signal: AbortSignal) {
    this.calls.push({ kind: 'get', at: this.clock.now(), req: orderNo });
    return this.answer(this.onGet(orderNo, this.count('get')), signal);
  }

  private count(kind: StubCall['kind']): number {
    return this.calls.filter((c) => c.kind === kind).length;
  }

  private answer(reply: Reply, signal: AbortSignal): Promise<RawResponse> {
    if (reply !== 'hang') return Promise.resolve(reply);
    return new Promise((_, reject) => {
      if (signal.aborted) reject(new Error('aborted'));
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }
}

export interface Harness {
  clock: Clock;
  source: FakeSource;
  transport: StubTransport;
  ledger: MemoryLedger;
  notes: Array<{ name: string; at: number }>;
  ctx: ClientContext;
  pending: Set<Promise<void>>;
  /** Run `task` (and anything it spawns) to completion, advancing fake real time. */
  run: (task: (ctx: ClientContext) => Promise<void>) => Promise<void>;
}

export function harness(opts: {
  schedule?: Schedule;
  load?: Partial<LoadProfileConfig>;
  clients?: Partial<ClientBehaviourConfig>;
}): Harness {
  const schedule = opts.schedule ?? loadSchedule('certification', REAL_START);
  const source = new FakeSource(REAL_START);
  const clock = new Clock(schedule, REAL_START, source);
  const transport = new StubTransport(clock);
  const ledger = new MemoryLedger();
  const notes: Harness['notes'] = [];
  const pending = new Set<Promise<void>>();
  const ctx: ClientContext = {
    clock,
    transport,
    ledger,
    clients: { ...config.clients, ...opts.clients },
    load: { ...config.load, dropResponseRate: 0, reentryRate: 0, ...opts.load },
    seed: config.seed,
    notes: (name) => notes.push({ name, at: clock.now() }),
    spawn: (task) => {
      const p = task();
      pending.add(p);
      void p.finally(() => pending.delete(p));
    },
  };
  return {
    clock,
    source,
    transport,
    ledger,
    notes,
    ctx,
    pending,
    run: async (task) => {
      let done = false;
      let failure: unknown;
      void task(ctx).then(
        () => (done = true),
        (e: unknown) => {
          failure = e;
          done = true;
        },
      );
      for (let i = 0; i < 2_000_000 && (!done || pending.size); i++) {
        if (failure) throw failure;
        await source.advanceBy(10_000);
      }
      if (failure) throw failure;
      if (!done) throw new Error('scenario did not finish');
    },
  };
}

/** Speed 1 from `at` on: the reference for "same virtual outcome". */
export function speedOneFrom(at: number): Schedule {
  return parseSchedule({ name: 'speed-1', segments: [{ from: new Date(at).toISOString(), speed: 1 }] });
}

export function attempts(entries: LedgerEntry[], ref?: string): LedgerAttempt[] {
  return entries.filter((e): e is LedgerAttempt => e.type === 'attempt' && (!ref || e.ref === ref));
}

export function plannedOrder(overrides: Partial<PlannedOrder> & Pick<PlannedOrder, 'ref' | 'source' | 'createdAt'>): PlannedOrder {
  return {
    intent: 'new',
    expected: 'deliver',
    retailerId: 'R-0400',
    sendAt: overrides.createdAt,
    lines: [{ productCode: 'NK-00001', quantity: 2, unitPrice: '1.00', promotionCode: null }],
    ...(overrides.source === 'rep' ? { repId: 'REP-01', clientKey: `T-${overrides.ref}` } : {}),
    ...overrides,
  };
}
