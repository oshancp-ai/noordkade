// Done-check (Step 1, reconciler self-test): a planted lost order and a planted duplicate with
// matching totals are both reported by identifier, and the CLI exits non-zero.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readLedger, type LedgerEntry, type LedgerOrder } from '../../tools/loadgen/ledger.ts';
import { reconcile, type DbOrder, type WarehouseOrder } from '../../tools/reconcile/core.ts';
import { readDbFile } from '../../tools/reconcile/read-db.ts';
import { readSimFile } from '../../tools/reconcile/read-sim.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const FIXTURES = join(import.meta.dirname, 'fixtures');

function load(name: string) {
  const dir = join(FIXTURES, name);
  return {
    dir,
    ledger: readLedger(join(dir, 'ledger.jsonl')),
    db: readDbFile(join(dir, 'db.json')),
    sim: readSimFile(join(dir, 'warehouse-dump.json')).orders,
  };
}

function runCli(name: string) {
  const dir = join(FIXTURES, name);
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tools/reconcile/main.ts', '--ledger', join(dir, 'ledger.jsonl'), '--db-file', join(dir, 'db.json'), '--sim-file', join(dir, 'warehouse-dump.json')],
    { cwd: ROOT, encoding: 'utf8' },
  );
}

describe('reconciler self-test', () => {
  it('the planted fixture has the same totals as the clean one', () => {
    const planted = load('planted');
    const ok = load('ok');
    const a = reconcile(planted.ledger, planted.db, planted.sim).totals;
    const b = reconcile(ok.ledger, ok.db, ok.sim).totals;
    expect(a).toEqual(b);
  });

  it('reports the planted lost order and the planted duplicate by identifier', () => {
    const { ledger, db, sim } = load('planted');
    const report = reconcile(ledger, db, sim);
    expect(report.ok).toBe(false);
    expect(report.notOk.map((j) => [j.ref, j.verdict])).toEqual([
      ['L-B', 'LOST'],
      ['L-C', 'DUPLICATED'],
    ]);
    expect(report.notOk[0]!.reason).toContain('N-0002');
    expect(report.notOk[1]!.orderNos).toEqual(['N-0003', 'N-0004']);
    expect(report.verdictCounts).toEqual({ OK: 5, LOST: 1, DUPLICATED: 1, UNEXPECTED: 0, UNFINISHED: 0 });
  });

  it('passes the clean fixture with every logical order OK', () => {
    const { ledger, db, sim } = load('ok');
    const report = reconcile(ledger, db, sim);
    expect(report.notOk).toEqual([]);
    expect(report.findings).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('CLI exits 1 on the planted fixture and names both orders', () => {
    const r = runCli('planted');
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/LOST\s+ref=L-B/);
    expect(r.stdout).toMatch(/DUPLICATED\s+ref=L-C/);
    expect(r.stdout).toContain('RESULT: NOT OK');
  });

  it('CLI exits 0 on the clean fixture', () => {
    const r = runCli('ok');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('RESULT: OK');
  });

  it('CLI exits 2 on missing arguments', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'tools/reconcile/main.ts'], { cwd: ROOT, encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});

// Small builders for the per-verdict cases.
const V = 1_798_700_000_000;
function lo(ref: string, expected: string, extra: Record<string, unknown> = {}): LedgerEntry {
  return { type: 'order', ref, source: 'rep', intent: 'new', expected, retailerId: 'R-1', repId: 'REP-1', clientKey: `T-${ref}`, createdAtVirtual: V, lines: 1, ...extra } as LedgerEntry;
}
function acc(ref: string, orderNo: string): LedgerEntry {
  return { type: 'attempt', ref, attemptNo: 1, kind: 'send', sentAtVirtual: V, sentAtReal: 0, answeredAtVirtual: V, answer: { httpStatus: 202, outcome: 'accepted', orderNo } };
}
function row(orderNo: string, ref: string, state: string, extra: Partial<DbOrder> = {}): DbOrder {
  return { orderNo, source: 'rep', retailerId: 'R-1', repId: 'REP-1', clientKey: `T-${ref}`, clientRef: ref, state, delayed: false, heldOf: null, failureCode: null, ...extra };
}
const recd = (orderNo: string): WarehouseOrder => ({ orderNo, recordedAt: V + 1 });
const verdictOf = (ledger: LedgerEntry[], db: DbOrder[], wh: WarehouseOrder[]) => reconcile(ledger, db, wh).judgements.map((j) => j.verdict);

describe('verdicts', () => {
  it('LOST: database says FULFILLED but the warehouse has no record', () => {
    expect(verdictOf([lo('a', 'deliver'), acc('a', 'N1')], [row('N1', 'a', 'FULFILLED')], [])).toEqual(['LOST']);
  });

  it('LOST: no order in the database and no answer', () => {
    expect(verdictOf([lo('a', 'deliver')], [], [])).toEqual(['LOST']);
  });

  it('LOST: a genuine top-up closed as a duplicate', () => {
    const j = reconcile([lo('t', 'deliver', { intent: 'top-up' }), acc('t', 'N1')], [row('N1', 't', 'CLOSED_DUPLICATE', { heldOf: 'N0' })], []).judgements[0]!;
    expect([j.verdict, j.reason]).toEqual(['LOST', 'genuine top-up closed as a duplicate']);
  });

  it('DUPLICATED: a re-entry released and delivered', () => {
    expect(verdictOf([lo('r', 'close-duplicate', { intent: 're-entry' }), acc('r', 'N2')], [row('N2', 'r', 'FULFILLED')], [recd('N2')])).toEqual(['DUPLICATED']);
  });

  describe('a re-entry of an order the warehouse rejects', () => {
    const FAILED = { failureCode: 'DISCONTINUED_PRODUCT' };
    const judged = (o: { expected?: LedgerOrder['expected']; related?: string; original?: DbOrder[]; repeat?: DbOrder[]; sim?: WarehouseOrder[] } = {}) => {
      const ledger = [
        lo('o', o.expected ?? 'warehouse-reject'), acc('o', 'N1'),
        lo('r', 'close-duplicate', { intent: 're-entry', relatedRef: o.related ?? 'o' }), acc('r', 'N2'),
      ];
      const db = [...(o.original ?? [row('N1', 'o', 'FAILED', FAILED)]), ...(o.repeat ?? [row('N2', 'r', 'FAILED', FAILED)])];
      return reconcile(ledger, db, o.sim ?? []).judgements[1]!;
    };

    it('OK: accepted after its original FAILED, then FAILED for the same reason', () => {
      expect(judged()).toMatchObject({ verdict: 'OK', reason: expect.stringContaining('original N1 FAILED') });
    });

    it('UNEXPECTED: every other way to end FAILED', () => {
      const other = { failureCode: 'PRICE_MISMATCH' };
      expect(judged({ repeat: [row('N2', 'r', 'FAILED', other)] }).verdict).toBe('UNEXPECTED');
      expect(judged({ original: [row('N1', 'o', 'FAILED')], repeat: [row('N2', 'r', 'FAILED')] }).verdict).toBe('UNEXPECTED'); // no reason
      expect(judged({ original: [row('N1', 'o', 'FULFILLED')], sim: [recd('N1')] }).verdict).toBe('UNEXPECTED');
      expect(judged({ sim: [recd('N1')] }).verdict).toBe('UNEXPECTED'); // the warehouse has the original after all
      expect(judged({ expected: 'deliver' }).verdict).toBe('UNEXPECTED'); // the original was a valid order
      expect(judged({ related: 'unknown' }).verdict).toBe('UNEXPECTED');
      expect(judged({ original: [] }).verdict).toBe('UNEXPECTED');
      expect(judged({ repeat: [row('N2', 'r', 'FAILED', { ...FAILED, heldOf: 'N1' })] }).verdict).toBe('UNEXPECTED'); // held, then released
      expect(judged({ repeat: [row('N2', 'r', 'FAILED', FAILED), row('N3', 'r', 'FAILED', FAILED)] }).verdict).toBe('UNEXPECTED');
    });

    it('DUPLICATED: the warehouse recorded the repeat', () => {
      expect(judged({ sim: [recd('N2')] }).verdict).toBe('DUPLICATED');
    });

    it('UNFINISHED: the repeat is still open', () => {
      expect(judged({ repeat: [row('N2', 'r', 'RETRY_WAIT')] }).verdict).toBe('UNFINISHED');
    });
  });

  it('DUPLICATED: two order numbers under one client key', () => {
    expect(verdictOf([lo('a', 'deliver'), acc('a', 'N1')], [row('N1', 'a', 'FULFILLED'), row('N2', 'x', 'FULFILLED', { clientKey: 'T-a' })], [recd('N1'), recd('N2')])).toEqual(['DUPLICATED']);
  });

  it('UNEXPECTED: a valid order FAILED', () => {
    expect(verdictOf([lo('a', 'deliver'), acc('a', 'N1')], [row('N1', 'a', 'FAILED', { failureCode: 'PRICE_MISMATCH' })], [])).toEqual(['UNEXPECTED']);
  });

  it('UNEXPECTED: a structurally invalid order was accepted', () => {
    expect(verdictOf([lo('a', 'intake-reject'), acc('a', 'N1')], [row('N1', 'a', 'RECEIVED')], [])).toEqual(['UNEXPECTED']);
  });

  it('UNEXPECTED: intake rejected an order only the warehouse may judge', () => {
    const rejected: LedgerEntry = { type: 'attempt', ref: 'a', attemptNo: 1, kind: 'send', sentAtVirtual: V, sentAtReal: 0, answeredAtVirtual: V, answer: { httpStatus: 200, outcome: 'rejected', reasons: ['unknown product'] } };
    expect(verdictOf([lo('a', 'warehouse-reject'), rejected], [], [])).toEqual(['UNEXPECTED']);
  });

  it('UNFINISHED: still HELD or retrying at the end of the run', () => {
    expect(verdictOf([lo('a', 'deliver'), acc('a', 'N1')], [row('N1', 'a', 'RETRY_WAIT', { delayed: true })], [])).toEqual(['UNFINISHED']);
    expect(verdictOf([lo('r', 'close-duplicate'), acc('r', 'N2')], [row('N2', 'r', 'HELD')], [])).toEqual(['UNFINISHED']);
  });

  it('keeps rep keys apart per rep (same tablet ID, two reps = two orders)', () => {
    const ledger = [lo('a', 'deliver', { clientKey: 'T-1' }), lo('b', 'deliver', { clientKey: 'T-1', repId: 'REP-2' })];
    const db = [row('N1', 'a', 'FULFILLED', { clientKey: 'T-1' }), row('N2', 'b', 'FULFILLED', { clientKey: 'T-1', repId: 'REP-2' })];
    expect(verdictOf(ledger, db, [recd('N1'), recd('N2')])).toEqual(['OK', 'OK']);
  });

  it('reports orders nobody intended and warehouse records we do not know', () => {
    const report = reconcile([lo('a', 'deliver'), acc('a', 'N1')], [row('N1', 'a', 'FULFILLED'), row('N9', 'zzz', 'FULFILLED', { clientKey: 'T-zzz' })], [recd('N1'), recd('N9'), recd('N-GHOST')]);
    expect(report.findings.map((f) => [f.kind, f.orderNo])).toEqual([
      ['ORPHAN_DB_ORDER', 'N9'],
      ['ORPHAN_WAREHOUSE_RECORD', 'N-GHOST'],
    ]);
    expect(report.ok).toBe(false);
  });
});

describe('intake-only mode (Step 2, no relay)', () => {
  const intakeVerdicts = (ledger: LedgerEntry[], db: DbOrder[]) =>
    reconcile(ledger, db, [], { intakeOnly: true }).judgements.map((j) => [j.verdict, j.reason]);

  it('OK: accepted and waiting for the relay; expected intake rejection answered with a reason', () => {
    const rejected: LedgerEntry = { ...acc('b', 'x'), answer: { httpStatus: 200, outcome: 'rejected', reasons: ['line 1: quantity must be a positive integer'] } } as LedgerEntry;
    const r = reconcile([lo('a', 'deliver'), acc('a', 'N1'), lo('b', 'intake-reject', { source: 'chain' }), rejected], [row('N1', 'a', 'RECEIVED')], [], { intakeOnly: true });
    expect(r.judgements.map((j) => j.verdict)).toEqual(['OK', 'OK']);
    expect(r.ok).toBe(true);
  });

  it('OK: a top-up HELD; UNEXPECTED: a plain new order HELD', () => {
    expect(intakeVerdicts([lo('t', 'deliver', { intent: 'top-up' }), acc('t', 'N2')], [row('N2', 't', 'HELD', { heldOf: 'N1' })])[0]![0]).toBe('OK');
    expect(intakeVerdicts([lo('n', 'deliver'), acc('n', 'N3')], [row('N3', 'n', 'HELD', { heldOf: 'N1' })])[0]![0]).toBe('UNEXPECTED');
  });

  it('LOST: answered with a number that is not in the database, or no order and no answer', () => {
    expect(intakeVerdicts([lo('a', 'deliver'), acc('a', 'N9')], [])[0]![0]).toBe('LOST');
    expect(intakeVerdicts([lo('a', 'deliver')], [])[0]![0]).toBe('LOST');
  });

  it('DUPLICATED: two orders for one logical order (by ref or key)', () => {
    expect(intakeVerdicts([lo('a', 'deliver'), acc('a', 'N1')], [row('N1', 'a', 'RECEIVED'), row('N2', 'a', 'RECEIVED')])[0]![0]).toBe('DUPLICATED');
  });

  it('a warehouse record in an intake-only run is a finding', () => {
    const r = reconcile([lo('a', 'deliver'), acc('a', 'N1')], [row('N1', 'a', 'RECEIVED')], [recd('N1')], { intakeOnly: true });
    expect(r.ok).toBe(false);
  });
});
