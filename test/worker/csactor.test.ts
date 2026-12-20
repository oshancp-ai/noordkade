// The scripted customer-service actor: working hours and decisions from the ledger.
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/index.ts';
import type { LedgerOrder } from '../../tools/loadgen/ledger.ts';
import { decideFor, isWorkingTime } from '../../tools/csactor/actor.ts';

const cs = loadConfig({}).customerService;
const at = (iso: string) => Date.parse(iso);

describe('customer-service actor', () => {
  it('works 08:00-18:00 Amsterdam time on every simulated day, including 1 January (A11)', () => {
    expect(isWorkingTime(at('2026-12-31T07:59:59+01:00'), cs)).toBe(false);
    expect(isWorkingTime(at('2026-12-31T08:00:00+01:00'), cs)).toBe(true);
    expect(isWorkingTime(at('2026-12-31T17:59:59+01:00'), cs)).toBe(true);
    expect(isWorkingTime(at('2026-12-31T18:00:00+01:00'), cs)).toBe(false);
    expect(isWorkingTime(at('2027-01-01T09:00:00+01:00'), cs)).toBe(true);
    expect(isWorkingTime(at('2027-01-02T03:00:00+01:00'), cs)).toBe(false);
  });

  it('closes a re-entry and releases a top-up; releases anything it cannot place', () => {
    const order = (ref: string, intent: string, expected: string) =>
      ({ type: 'order', ref, source: 'rep', intent, expected, retailerId: 'R-1', createdAtVirtual: 0, lines: 1 }) as LedgerOrder;
    const ledger = new Map([
      ['L-1-R', order('L-1-R', 're-entry', 'close-duplicate')],
      ['L-2', order('L-2', 'top-up', 'deliver')],
    ]);
    expect(decideFor({ orderNo: 'N1', clientRef: 'L-1-R', heldOf: 'N0' }, ledger).decision).toBe('close');
    expect(decideFor({ orderNo: 'N2', clientRef: 'L-2' }, ledger).decision).toBe('release');
    expect(decideFor({ orderNo: 'N3', clientRef: 'unknown' }, ledger).decision).toBe('release');
  });
});
