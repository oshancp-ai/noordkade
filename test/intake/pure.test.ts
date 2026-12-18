// Pure intake parts: validation, content hash, status texts and the rule decision (rules 4, 5a-c).
import { describe, expect, it } from 'vitest';
import { canonicalLines, contentHash, normaliseDecimal } from '../../src/intake/content-hash.ts';
import { decide, type Candidate, type Incoming } from '../../src/intake/rules.ts';
import { validateBatchEnvelope, validateChainOrder, validateLines, validateSingle, type Line } from '../../src/intake/validate.ts';
import { apiState, statusText } from '../../src/status/index.ts';

const limits = { maxLinesPerOrder: 1000, maxOrdersPerBatch: 100 };
const line = (i: number, over: Partial<Line> = {}) => ({ productCode: `NK-${String(i).padStart(5, '0')}`, quantity: 2, unitPrice: '4.35', promotionCode: null, ...over });
const lines = (n: number) => Array.from({ length: n }, (_, i) => line(i + 1));

describe('structural validation', () => {
  it('accepts a 1,000-line order and rejects 1,001 lines', () => {
    expect(validateLines(lines(1000), limits).ok).toBe(true);
    const r = validateLines(lines(1001), limits);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reasons[0]).toMatch(/at most 1000 lines/);
  });

  it('rejects an order without lines', () => {
    expect(validateLines([], limits)).toEqual({ ok: false, reasons: ['an order needs at least one line'] });
  });

  it.each([
    [{ productCode: '' }, 'product code is missing'],
    [{ quantity: 0 }, 'quantity must be a positive integer'],
    [{ quantity: -3 }, 'quantity must be a positive integer'],
    [{ quantity: 1.5 }, 'quantity must be a positive integer'],
    [{ unitPrice: '-1.00' }, 'unit price must be a non-negative decimal'],
    [{ unitPrice: 'abc' }, 'unit price must be a non-negative decimal'],
  ] as const)('reports %o by line number', (over, reason) => {
    const r = validateLines([line(1), line(2, over as Partial<Line>)], limits);
    expect(r).toEqual({ ok: false, reasons: [`line 2: ${reason}`] });
  });

  it('never checks product codes, prices or promotions against anything', () => {
    const r = validateLines([line(1, { productCode: 'NO-SUCH-PRODUCT', unitPrice: '999999.99', promotionCode: 'MADE-UP' })], limits);
    expect(r.ok).toBe(true);
  });

  it('keeps the price as sent, accepts a JSON number, and treats an empty promotion code as none', () => {
    const r = validateLines([{ productCode: 'A', quantity: '3', unitPrice: 4.3, promotionCode: '' }], limits);
    expect(r).toEqual({ ok: true, value: [{ productCode: 'A', quantity: 3, unitPrice: '4.3', promotionCode: null }] });
  });

  it('requires rep ID and tablet order ID for reps, nothing for the portal', () => {
    expect(validateSingle({ source: 'rep', retailerId: 'R-1', lines: [line(1)] }, limits)).toEqual({
      ok: false,
      reasons: ['rep ID is missing', 'tablet order ID is missing'],
    });
    expect(validateSingle({ source: 'portal', retailerId: 'R-1', lines: [line(1)] }, limits).ok).toBe(true);
  });

  it('reads the tablet time but requires an offset', () => {
    const ok = validateSingle({ source: 'rep', retailerId: 'R-1', repId: 'REP-1', tabletOrderId: 'T-1', clientCreatedAt: '2026-12-30T10:02:11+01:00', lines: [line(1)] }, limits);
    expect(ok.ok && ok.value.clientCreatedAt).toBe(Date.parse('2026-12-30T09:02:11Z'));
    const bad = validateSingle({ source: 'rep', retailerId: 'R-1', repId: 'REP-1', tabletOrderId: 'T-1', clientCreatedAt: '2026-12-30 10:02', lines: [line(1)] }, limits);
    expect(bad.ok).toBe(false);
  });

  it('checks the batch envelope and each chain order on its own', () => {
    expect(validateBatchEnvelope({ chainId: 'CH-1', orders: new Array(101).fill({}) }, limits).ok).toBe(false);
    expect(validateBatchEnvelope({ chainId: 'CH-1', orders: [] }, limits).ok).toBe(false);
    expect(validateChainOrder({ retailerId: 'R-1', lines: [line(1)] }, limits)).toEqual({ ok: false, reasons: ['PO number is missing'] });
  });
});

describe('content hash', () => {
  it('ignores line order', () => {
    expect(contentHash('R-1', [line(1), line(2)])).toBe(contentHash('R-1', [line(2), line(1)]));
  });

  it('treats "4.3" and "4.30" as the same price, and no promotion as ""', () => {
    expect(contentHash('R-1', [line(1, { unitPrice: '4.3' })])).toBe(contentHash('R-1', [line(1, { unitPrice: '4.30' })]));
    expect(normaliseDecimal('004.500')).toBe('4.5');
    expect(normaliseDecimal('4.00')).toBe('4');
    expect(normaliseDecimal('0.0')).toBe('0');
    expect(canonicalLines([line(1, { promotionCode: null })])).toEqual(canonicalLines([{ ...line(1), promotionCode: null }]));
  });

  it('differs by retailer, quantity, price, promotion code and multiplicity', () => {
    const base = contentHash('R-1', [line(1)]);
    expect(contentHash('R-2', [line(1)])).not.toBe(base);
    expect(contentHash('R-1', [line(1, { quantity: 3 })])).not.toBe(base);
    expect(contentHash('R-1', [line(1, { unitPrice: '4.36' })])).not.toBe(base);
    expect(contentHash('R-1', [line(1, { promotionCode: 'P' })])).not.toBe(base);
    expect(contentHash('R-1', [line(1), line(1)])).not.toBe(base);
  });
});

describe('status texts', () => {
  it('shows internal states as ACCEPTED, or DELAYED once flagged', () => {
    expect(apiState('RECEIVED', false)).toBe('ACCEPTED');
    expect(apiState('RETRY_WAIT', true)).toBe('DELAYED');
    expect(apiState('FULFILLED', true)).toBe('FULFILLED');
    expect(apiState('HELD', false)).toBe('HELD');
  });

  it('uses "failed" only for warehouse rejections and names the order a hold may repeat', () => {
    expect(statusText('FAILED', { failureText: 'Unknown product code' })).toBe('Failed: Unknown product code. Enter a corrected order if you still need the goods');
    expect(statusText('HELD', { heldOf: 'NK-2026-000001' })).toMatch(/may repeat order NK-2026-000001/);
    expect(statusText('DELAYED')).toMatch(/We will still deliver this order\. Do not enter it again/);
  });
});

describe('rule decision (rules 4 and 5)', () => {
  const MIN = 60_000;
  const settings = { identicalWindowMs: 10 * MIN, reentryHoldLookbackMs: 96 * 60 * MIN };
  const T = Date.parse('2026-12-31T16:00:00+01:00');
  const cand = (over: Partial<Candidate> = {}): Candidate => ({
    orderNo: 'NK-1', source: 'rep', key: 'rep:A', acceptedAt: T, state: 'RECEIVED', delayedAt: null, fulfilledAt: null, ...over,
  });
  const rep: Incoming = { source: 'rep', key: 'rep:B' };
  const portal: Incoming = { source: 'portal', key: null };
  const at = (min: number, sec = 0) => T + min * MIN + sec * 1000;

  it('accepts when nothing identical exists', () => {
    expect(decide(rep, [], at(1), settings)).toEqual({ kind: 'accept' });
  });

  it('rule 4: portal merges into an identical order from any source within 10 minutes (9:59 yes, 10:00 no)', () => {
    expect(decide(portal, [cand()], at(9, 59), settings)).toEqual({ kind: 'merge', orderNo: 'NK-1', rule: '4' });
    expect(decide(portal, [cand({ state: 'FULFILLED', fulfilledAt: at(1) })], at(10), settings)).toEqual({ kind: 'accept' });
  });

  it('rule 5a: keyed order with a different key within 10 minutes is held, even if the first is already fulfilled', () => {
    expect(decide(rep, [cand({ state: 'FULFILLED', fulfilledAt: at(0, 10) })], at(9, 59), settings)).toEqual({ kind: 'hold', heldOf: 'NK-1', rule: '5a' });
    expect(decide(rep, [cand({ source: 'portal', key: null })], at(2), settings)).toMatchObject({ kind: 'hold', rule: '5a' });
  });

  it('rule 5b: identical order unfulfilled after 10 minutes holds any source (10:00 and 10:01)', () => {
    expect(decide(rep, [cand()], at(10), settings)).toEqual({ kind: 'hold', heldOf: 'NK-1', rule: '5b' });
    expect(decide(portal, [cand({ delayedAt: at(10) })], at(10, 1), settings)).toEqual({ kind: 'hold', heldOf: 'NK-1', rule: '5b' });
  });

  it('a genuine top-up after a normal fulfilled order (never delayed) is accepted after 10 minutes', () => {
    expect(decide(rep, [cand({ state: 'FULFILLED', fulfilledAt: at(0, 9) })], at(10, 1), settings)).toEqual({ kind: 'accept' });
  });

  it('rule 5c: ever DELAYED and fulfilled within 96 h is held; at 96 h it is not', () => {
    const delayedOriginal = cand({ state: 'FULFILLED', delayedAt: at(10), fulfilledAt: at(30) });
    expect(decide(rep, [delayedOriginal], at(30 + 96 * 60 - 1), settings)).toEqual({ kind: 'hold', heldOf: 'NK-1', rule: '5c' });
    expect(decide(rep, [delayedOriginal], at(30 + 96 * 60), settings)).toEqual({ kind: 'accept' });
  });

  it('ignores FAILED and CLOSED_DUPLICATE originals', () => {
    expect(decide(rep, [cand({ state: 'FAILED' })], at(1), settings)).toEqual({ kind: 'accept' });
    expect(decide(portal, [cand({ state: 'CLOSED_DUPLICATE' })], at(1), settings)).toEqual({ kind: 'accept' });
  });

  it('points a hold at the original rather than at an earlier held repeat', () => {
    const original = cand({ orderNo: 'NK-1', acceptedAt: at(-30) });
    const heldRepeat = cand({ orderNo: 'NK-2', acceptedAt: at(-20), state: 'HELD', key: 'rep:C' });
    expect(decide(rep, [heldRepeat, original], at(0), settings)).toEqual({ kind: 'hold', heldOf: 'NK-1', rule: '5b' });
  });
});
