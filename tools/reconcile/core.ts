// Reconciler core: joins ledger <-> database <-> warehouse by identifier and judges every
// logical order on its own. Totals are never compared, so one lost order cannot hide behind
// one duplicate. Pure: no I/O.
import type { LedgerAttempt, LedgerEntry, LedgerOrder } from '../loadgen/ledger.ts';

/** One row of our orders table (Step 2 schema), as the reconciler needs it. */
export interface DbOrder {
  orderNo: string;
  source: string;
  retailerId: string;
  repId: string | null;
  clientKey: string | null;
  clientRef: string | null;
  state: string; // RECEIVED | SUBMITTING | RETRY_WAIT | HELD | FULFILLED | FAILED | CLOSED_DUPLICATE
  delayed: boolean;
  heldOf: string | null;
  failureCode: string | null;
}

/** One order number in the warehouse dump. */
export interface WarehouseOrder {
  orderNo: string;
  recordedAt: number | null;
}

export type Verdict = 'OK' | 'LOST' | 'DUPLICATED' | 'UNEXPECTED' | 'UNFINISHED';

export interface Judgement {
  ref: string;
  source: string;
  intent: string;
  expected: string;
  clientKey: string | null;
  orderNos: string[];
  warehouseRecords: number;
  dbStates: string[];
  verdict: Verdict;
  reason: string;
}

export interface Finding {
  kind: 'ORPHAN_DB_ORDER' | 'ORPHAN_WAREHOUSE_RECORD';
  orderNo: string;
  verdict: Exclude<Verdict, 'OK'>;
  reason: string;
}

export interface Report {
  verdictCounts: Record<Verdict, number>;
  logicalOrders: number;
  notOk: Judgement[];
  findings: Finding[];
  judgements: Judgement[];
  totals: { intendedDeliveries: number; warehouseRecords: number; dbOrders: number };
  ok: boolean;
}

const OPEN_STATES = new Set(['RECEIVED', 'SUBMITTING', 'RETRY_WAIT', 'ACCEPTED', 'HELD']);

/** Key scope per source, as intake scopes idempotency keys: chain (retailer, PO), rep (rep, tablet ID). */
function keyOf(source: string, retailerId: string, repId: string | null | undefined, key: string | null | undefined): string | null {
  if (!key) return null;
  return source === 'rep' ? `rep|${repId ?? ''}|${key}` : `${source}|${retailerId}|${key}`;
}

export interface ReconcileOptions {
  /**
   * Intake-only (Step 2, no relay yet): judges what intake did. Each logical order must have
   * exactly one live order (accepted, or HELD for a top-up / re-entry) or its expected rejection
   * with a reason. Nothing is sent to the warehouse, so open states are OK here, not UNFINISHED.
   */
  intakeOnly?: boolean;
}

export function reconcile(ledger: LedgerEntry[], db: DbOrder[], warehouse: WarehouseOrder[], options: ReconcileOptions = {}): Report {
  const orders = ledger.filter((e): e is LedgerOrder => e.type === 'order');
  const attemptsByRef = new Map<string, LedgerAttempt[]>();
  for (const e of ledger) {
    if (e.type !== 'attempt') continue;
    const list = attemptsByRef.get(e.ref) ?? [];
    list.push(e);
    attemptsByRef.set(e.ref, list);
  }

  const dbByNo = new Map(db.map((o) => [o.orderNo, o]));
  const dbByRef = new Map<string, DbOrder[]>();
  const dbByKey = new Map<string, DbOrder[]>();
  for (const o of db) {
    if (o.clientRef) dbByRef.set(o.clientRef, [...(dbByRef.get(o.clientRef) ?? []), o]);
    const k = keyOf(o.source, o.retailerId, o.repId, o.clientKey);
    if (k) dbByKey.set(k, [...(dbByKey.get(k) ?? []), o]);
  }
  const recorded = new Map(warehouse.filter((w) => w.recordedAt !== null).map((w) => [w.orderNo, w]));

  /**
   * PLAN intake rule 5: a repeat of a FAILED order is accepted, not held, so it ends FAILED like
   * its original (the warehouse rejects the same contents again). Returns that original, or
   * undefined unless: the original was planned as a warehouse rejection; both are one order, FAILED
   * with the same code; the repeat was never held; and the warehouse recorded neither.
   * Not checked here: that the original had already FAILED when the repeat came in (we store no
   * time of failure). Both being rejected, a missed hold could not cause a second delivery.
   */
  const orderByRef = new Map(orders.map((o) => [o.ref, o]));
  const originalFailedAlike = (lo: LedgerOrder, rows: DbOrder[]): DbOrder | undefined => {
    if (!lo.relatedRef || orderByRef.get(lo.relatedRef)?.expected !== 'warehouse-reject') return undefined;
    const originals = dbByRef.get(lo.relatedRef) ?? [];
    const [original, repeat] = [originals[0], rows[0]];
    if (originals.length !== 1 || rows.length !== 1 || !original || !repeat) return undefined;
    const alike = original.state === 'FAILED' && repeat.state === 'FAILED' && !!original.failureCode && original.failureCode === repeat.failureCode;
    return alike && !repeat.heldOf && !recorded.has(original.orderNo) && !recorded.has(repeat.orderNo) ? original : undefined;
  };

  const claimedOrderNos = new Set<string>();
  const judgements: Judgement[] = orders.map((lo) => {
    const attempts = attemptsByRef.get(lo.ref) ?? [];
    // Order numbers this logical order owns: by client ref, by client key, and from any answer.
    const owned = new Map<string, DbOrder | undefined>();
    for (const o of dbByRef.get(lo.ref) ?? []) owned.set(o.orderNo, o);
    const k = keyOf(lo.source, lo.retailerId, lo.repId, lo.clientKey);
    if (k) for (const o of dbByKey.get(k) ?? []) owned.set(o.orderNo, o);
    const answeredNos = new Set(attempts.map((a) => a.answer.orderNo).filter((n): n is string => !!n));
    for (const no of answeredNos) if (!owned.has(no)) owned.set(no, dbByNo.get(no));
    for (const no of owned.keys()) claimedOrderNos.add(no);

    const orderNos = [...owned.keys()].sort();
    const rows = [...owned.values()].filter((o): o is DbOrder => !!o);
    const records = orderNos.filter((no) => recorded.has(no)).length;
    const rejectedAnswer = attempts.find((a) => a.answer.outcome === 'rejected' && (a.answer.reasons?.length ?? 0) > 0);
    const base = {
      ref: lo.ref,
      source: lo.source,
      intent: lo.intent,
      expected: lo.expected,
      clientKey: lo.clientKey ?? null,
      orderNos,
      warehouseRecords: records,
      dbStates: rows.map((r) => (r.delayed ? `${r.state}+DELAYED` : r.state)),
    };
    const judge = (verdict: Verdict, reason: string): Judgement => ({ ...base, verdict, reason });

    // Answered with an order number that our database does not have: accepted, then lost.
    const missing = [...answeredNos].filter((no) => !dbByNo.has(no));
    if (missing.length) return judge('LOST', `answered with order number(s) ${missing.join(', ')} that are not in the database`);
    if (records > 1) return judge('DUPLICATED', `${records} warehouse records for one intended order`);
    if (options.intakeOnly) return judgeIntake(lo, rows, attempts, rejectedAnswer, judge);

    switch (lo.expected) {
      case 'deliver': {
        if (rejectedAnswer && rows.length === 0) return judge('UNEXPECTED', `valid order rejected at intake: ${rejectedAnswer.answer.reasons!.join('; ')}`);
        if (rows.length === 0) return judge('LOST', 'no order in the database and no rejection answer');
        if (rows.length > 1) {
          const extra = rows.filter((r) => r.state !== 'CLOSED_DUPLICATE');
          if (extra.length > 1) return judge('DUPLICATED', `${extra.length} live orders in the database for one intended order`);
        }
        const fulfilled = rows.find((r) => r.state === 'FULFILLED');
        if (fulfilled && records === 1 && recorded.has(fulfilled.orderNo)) return judge('OK', 'fulfilled, one warehouse record');
        if (fulfilled && records === 0) return judge('LOST', `database says FULFILLED (${fulfilled.orderNo}) but the warehouse has no record`);
        if (fulfilled) return judge('UNEXPECTED', 'fulfilled, but the warehouse record belongs to another order number');
        if (rows.some((r) => r.state === 'FAILED')) return judge('UNEXPECTED', `valid order FAILED (${rows.find((r) => r.state === 'FAILED')!.failureCode})`);
        if (rows.every((r) => r.state === 'CLOSED_DUPLICATE')) {
          return judge('LOST', lo.intent === 'top-up' ? 'genuine top-up closed as a duplicate' : 'intended order closed as a duplicate');
        }
        if (rows.some((r) => OPEN_STATES.has(r.state))) {
          return judge('UNFINISHED', `still ${base.dbStates.join(', ')} at the end of the run${records ? ' (the warehouse has it)' : ''}`);
        }
        return judge('UNEXPECTED', `unknown state(s) ${base.dbStates.join(', ')}`);
      }
      case 'warehouse-reject': {
        if (records > 0) return judge('UNEXPECTED', 'the warehouse recorded an order it should have rejected');
        if (rows.length === 0) {
          return rejectedAnswer
            ? judge('UNEXPECTED', `rejected at intake, but intake must not judge what the warehouse owns: ${rejectedAnswer.answer.reasons!.join('; ')}`)
            : judge('LOST', 'no order in the database and no rejection answer');
        }
        const failed = rows.find((r) => r.state === 'FAILED');
        if (failed && failed.failureCode) return judge('OK', `FAILED with the warehouse's reason ${failed.failureCode}`);
        if (failed) return judge('UNEXPECTED', 'FAILED without a reason');
        if (rows.some((r) => OPEN_STATES.has(r.state))) return judge('UNFINISHED', `still ${base.dbStates.join(', ')} at the end of the run`);
        return judge('UNEXPECTED', `ended ${base.dbStates.join(', ')} instead of FAILED`);
      }
      case 'intake-reject': {
        if (rows.length > 0) return judge('UNEXPECTED', `structurally invalid order was accepted (${base.dbStates.join(', ')})`);
        if (rejectedAnswer) return judge('OK', `rejected at intake: ${rejectedAnswer.answer.reasons!.join('; ')}`);
        return judge('LOST', 'never got an answer with a reason');
      }
      case 'close-duplicate': {
        if (rows.length === 0) return judge('LOST', 'the re-entry reached no visible state');
        if (records > 0) return judge('DUPLICATED', 'the re-entry was sent to the warehouse as a second delivery');
        if (rows.every((r) => r.state === 'CLOSED_DUPLICATE')) return judge('OK', `closed as a repeat of ${rows[0]!.heldOf ?? '?'}`);
        if (rows.some((r) => OPEN_STATES.has(r.state))) return judge('UNFINISHED', `still ${base.dbStates.join(', ')} at the end of the run`);
        const failedOriginal = originalFailedAlike(lo, rows);
        if (failedOriginal) return judge('OK', `accepted after its original ${failedOriginal.orderNo} FAILED, then FAILED for the same reason ${failedOriginal.failureCode}`);
        return judge('UNEXPECTED', `ended ${base.dbStates.join(', ')} instead of CLOSED_DUPLICATE`);
      }
    }
  });

  const findings: Finding[] = [];
  if (options.intakeOnly) {
    for (const w of recorded.values()) {
      findings.push({ kind: 'ORPHAN_WAREHOUSE_RECORD', orderNo: w.orderNo, verdict: 'UNEXPECTED', reason: 'the warehouse has a record, but intake-only runs have no relay' });
    }
  }
  for (const o of db) {
    if (!claimedOrderNos.has(o.orderNo)) {
      findings.push({ kind: 'ORPHAN_DB_ORDER', orderNo: o.orderNo, verdict: 'UNEXPECTED', reason: `order in the database (${o.state}, ref ${o.clientRef ?? 'none'}) that no logical order intended` });
    }
  }
  for (const w of options.intakeOnly ? [] : recorded.values()) {
    if (!dbByNo.has(w.orderNo)) {
      findings.push({ kind: 'ORPHAN_WAREHOUSE_RECORD', orderNo: w.orderNo, verdict: 'DUPLICATED', reason: 'the warehouse recorded an order number our database does not have' });
    }
  }

  const verdictCounts: Record<Verdict, number> = { OK: 0, LOST: 0, DUPLICATED: 0, UNEXPECTED: 0, UNFINISHED: 0 };
  for (const j of judgements) verdictCounts[j.verdict]++;
  const notOk = judgements.filter((j) => j.verdict !== 'OK');
  return {
    verdictCounts,
    logicalOrders: judgements.length,
    notOk,
    findings,
    judgements,
    totals: {
      intendedDeliveries: orders.filter((o) => o.expected === 'deliver').length,
      warehouseRecords: recorded.size,
      dbOrders: db.length,
    },
    ok: notOk.length === 0 && findings.length === 0,
  };
}

/** Intake-only verdict for one logical order (see ReconcileOptions.intakeOnly). */
function judgeIntake(
  lo: LedgerOrder,
  rows: DbOrder[],
  attempts: LedgerAttempt[],
  rejectedAnswer: LedgerAttempt | undefined,
  judge: (verdict: Verdict, reason: string) => Judgement,
): Judgement {
  const conflict = attempts.find((a) => a.answer.outcome === 'conflict');
  if (lo.expected === 'intake-reject') {
    if (rows.length > 0) return judge('UNEXPECTED', `structurally invalid order was accepted (${rows.map((r) => r.state).join(', ')})`);
    if (rejectedAnswer) return judge('OK', `rejected at intake: ${rejectedAnswer.answer.reasons!.join('; ')}`);
    return judge('LOST', 'never got an answer with a reason');
  }
  if (rows.length === 0) {
    if (rejectedAnswer) return judge('UNEXPECTED', `rejected at intake: ${rejectedAnswer.answer.reasons!.join('; ')}`);
    if (conflict) return judge('UNEXPECTED', `key conflict: ${(conflict.answer.reasons ?? []).join('; ')}`);
    return judge('LOST', 'no order in the database and no rejection answer');
  }
  const live = rows.filter((r) => r.state !== 'CLOSED_DUPLICATE');
  if (live.length > 1) return judge('DUPLICATED', `${live.length} orders in the database for one intended order`);
  const row = live[0] ?? rows[0]!;
  if (conflict) return judge('UNEXPECTED', `key conflict on a retry of the same order: ${(conflict.answer.reasons ?? []).join('; ')}`);
  if (row.state === 'HELD') {
    return lo.intent === 'top-up' || lo.intent === 're-entry'
      ? judge('OK', `HELD (repeats ${row.heldOf ?? '?'}): no relay yet, so its original is still unfulfilled`)
      : judge('UNEXPECTED', `a new order was HELD (repeats ${row.heldOf ?? '?'})`);
  }
  if (OPEN_STATES.has(row.state)) return judge('OK', `accepted as ${row.orderNo}, waiting for the relay`);
  return judge('UNEXPECTED', `state ${row.state} in an intake-only run`);
}
