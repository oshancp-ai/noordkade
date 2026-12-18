// The warehouse's memory: which Noordkade order numbers it has recorded, and every attempt.
// Recording is atomic per order number (single-threaded check-and-set). Every event goes to an
// append-only journal, replayed on start, so a simulator restart keeps its records.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type AttemptOutcome =
  | 'recorded' // 2xx: new order recorded
  | 'known' // 409: already recorded
  | 'rejected' // 422
  | 'unavailable' // quick 503, nothing recorded
  | 'hang' // random timeout: no response; may record later
  | 'outage' // hang during an outage, nothing recorded
  | 'too-many'; // 429

export interface Attempt {
  n: number;
  at: number; // virtual ms
  outcome: AttemptOutcome;
  recordAfterMs?: number | null; // hangs only: when the hung call records, if at all
}

export interface OrderRecord {
  orderNo: string;
  retailerId: string | null;
  recordedAt: number | null;
  recordedByAttempt: number | null;
  attempts: Attempt[];
  lateRecordNoops: number; // a hung call tried to record after the order was already known
  rejection: string | null;
}

export interface OutageEvent {
  at: number;
  active: boolean;
  cause: 'schedule' | 'admin';
}

type JournalEvent =
  | { t: 'attempt'; orderNo: string; retailerId: string | null; attempt: Attempt }
  | { t: 'record'; orderNo: string; at: number; attempt: number }
  | { t: 'late-noop'; orderNo: string; at: number; attempt: number }
  | { t: 'reject'; orderNo: string; code: string }
  | { t: 'lookup'; orderNo: string; at: number; outcome: string }
  | { t: 'outage'; event: OutageEvent };

export interface Dump {
  virtualNow: number;
  outageEvents: OutageEvent[];
  lookups: number;
  orders: OrderRecord[];
}

export class WarehouseState {
  private readonly orders = new Map<string, OrderRecord>();
  private readonly outageEvents: OutageEvent[] = [];
  private lookups = 0;

  constructor(private readonly journalPath: string | null) {
    if (journalPath && existsSync(journalPath)) {
      for (const line of readFileSync(journalPath, 'utf8').split('\n')) {
        if (line.trim()) this.apply(JSON.parse(line) as JournalEvent);
      }
    }
    if (journalPath) mkdirSync(dirname(journalPath), { recursive: true });
  }

  /** Start a new attempt for an order number; returns its attempt number (1-based). */
  beginAttempt(orderNo: string, retailerId: string | null, at: number, outcome: AttemptOutcome, recordAfterMs?: number | null): number {
    const n = (this.orders.get(orderNo)?.attempts.length ?? 0) + 1;
    const attempt: Attempt = { n, at, outcome, ...(recordAfterMs !== undefined ? { recordAfterMs } : {}) };
    this.write({ t: 'attempt', orderNo, retailerId, attempt });
    return n;
  }

  /** Atomic: records the order if it is new. Returns false if it was already known. */
  recordIfNew(orderNo: string, at: number, attempt: number): boolean {
    if (this.isRecorded(orderNo)) return false;
    this.write({ t: 'record', orderNo, at, attempt });
    return true;
  }

  noteLateRecordNoop(orderNo: string, at: number, attempt: number): void {
    this.write({ t: 'late-noop', orderNo, at, attempt });
  }

  noteRejection(orderNo: string, code: string): void {
    this.write({ t: 'reject', orderNo, code });
  }

  noteLookup(orderNo: string, at: number, outcome: string): void {
    this.write({ t: 'lookup', orderNo, at, outcome });
  }

  noteOutage(event: OutageEvent): void {
    this.write({ t: 'outage', event });
  }

  isRecorded(orderNo: string): boolean {
    return (this.orders.get(orderNo)?.recordedAt ?? null) !== null;
  }

  get(orderNo: string): OrderRecord | undefined {
    return this.orders.get(orderNo);
  }

  dump(virtualNow: number): Dump {
    return {
      virtualNow,
      outageEvents: [...this.outageEvents],
      lookups: this.lookups,
      orders: [...this.orders.values()].map((o) => ({ ...o, attempts: [...o.attempts] })),
    };
  }

  private write(event: JournalEvent): void {
    if (this.journalPath) appendFileSync(this.journalPath, `${JSON.stringify(event)}\n`);
    this.apply(event);
  }

  private apply(event: JournalEvent): void {
    switch (event.t) {
      case 'attempt': {
        const o = this.entry(event.orderNo, event.retailerId);
        o.attempts.push(event.attempt);
        break;
      }
      case 'record': {
        const o = this.entry(event.orderNo, null);
        if (o.recordedAt === null) {
          o.recordedAt = event.at;
          o.recordedByAttempt = event.attempt;
        }
        break;
      }
      case 'late-noop':
        this.entry(event.orderNo, null).lateRecordNoops++;
        break;
      case 'reject':
        this.entry(event.orderNo, null).rejection = event.code;
        break;
      case 'lookup':
        this.lookups++;
        break;
      case 'outage':
        this.outageEvents.push(event.event);
        break;
    }
  }

  private entry(orderNo: string, retailerId: string | null): OrderRecord {
    let o = this.orders.get(orderNo);
    if (!o) {
      o = { orderNo, retailerId, recordedAt: null, recordedByAttempt: null, attempts: [], lateRecordNoops: 0, rejection: null };
      this.orders.set(orderNo, o);
    } else if (retailerId && !o.retailerId) {
      o.retailerId = retailerId;
    }
    return o;
  }
}
