// The ledger: what the load generator intended and everything it sent and received, one JSON
// object per line. The reconciler judges every logical order from it, by identifier.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { realNow } from '../../src/clock/index.ts';

export type Source = 'chain' | 'rep' | 'portal';

/** Why this logical order exists. Retries and resends are attempts, not logical orders. */
export type Intent = 'new' | 're-entry' | 'top-up' | 'corrected';

/** What must have happened to it by the end of the run. */
export type Expected =
  | 'deliver' // fulfilled with exactly one warehouse record
  | 'warehouse-reject' // FAILED with the warehouse's reason, never recorded
  | 'intake-reject' // answered "rejected" with a reason at intake, never stored as an order
  | 'close-duplicate'; // a re-entry: CLOSED_DUPLICATE, and its original fulfilled once

export type AttemptKind =
  | 'send' // first submission
  | 'retry' // rep app retry (same key)
  | 'resend' // chain integration resend of the same batch
  | 'manual-resend' // chain staff resend later (A9)
  | 'replay' // tablet replay after being offline
  | 'reclick'; // portal user clicks again

/** The intake answer, normalised by the load generator so the reconciler is wire-format free. */
export interface Answer {
  httpStatus: number | null; // null = no answer (timeout / connection error)
  outcome: 'accepted' | 'rejected' | 'conflict' | 'unavailable' | 'error' | 'no-answer';
  orderNo?: string;
  state?: string;
  reasons?: string[];
}

export interface LedgerOrder {
  type: 'order';
  ref: string; // logical order ID; sent as X-Client-Ref / clientRef
  source: Source;
  intent: Intent;
  expected: Expected;
  retailerId: string;
  repId?: string;
  chainId?: string;
  clientKey?: string; // chain PO number or tablet order ID; none for portal
  relatedRef?: string; // re-entry/top-up: the original; corrected: the rejected order it replaces
  createdAtVirtual: number;
  lines: number;
  plantedFault?: string; // e.g. UNKNOWN_PRODUCT, or the structural defect for intake rejects
}

export interface LedgerAttempt {
  type: 'attempt';
  ref: string;
  attemptNo: number;
  kind: AttemptKind;
  batchId?: string;
  sentAtVirtual: number;
  sentAtReal: number;
  answer: Answer;
  answeredAtVirtual: number;
  /** The client received this answer but behaves as if it was lost (failure injection). */
  droppedByClient?: boolean;
}

export interface LedgerStatus {
  type: 'status';
  ref: string;
  orderNo: string;
  state: string;
  delayed: boolean;
  atVirtual: number;
}

export interface LedgerEvent {
  type: 'event';
  name: string;
  atVirtual: number;
  atReal: number;
  detail?: Record<string, unknown>;
}

export type LedgerEntry = LedgerOrder | LedgerAttempt | LedgerStatus | LedgerEvent;

export interface Ledger {
  write(entry: LedgerEntry): void;
  event(name: string, atVirtual: number, detail?: Record<string, unknown>): void;
}

/** In-memory ledger for tests. */
export class MemoryLedger implements Ledger {
  readonly entries: LedgerEntry[] = [];

  write(entry: LedgerEntry): void {
    this.entries.push(entry);
  }

  event(name: string, atVirtual: number, detail?: Record<string, unknown>): void {
    this.write({ type: 'event', name, atVirtual, atReal: 0, ...(detail ? { detail } : {}) });
  }
}

export class LedgerWriter implements Ledger {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  write(entry: LedgerEntry): void {
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
  }

  event(name: string, atVirtual: number, detail?: Record<string, unknown>): void {
    this.write({ type: 'event', name, atVirtual, atReal: realNow(), ...(detail ? { detail } : {}) });
  }
}

export function readLedger(path: string): LedgerEntry[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l) as LedgerEntry;
      } catch {
        throw new Error(`ledger ${path}: line ${i + 1} is not JSON`);
      }
    });
}
