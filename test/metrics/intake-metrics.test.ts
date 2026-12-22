// Intake metrics: route templates as labels (never order numbers), outcome counters per source,
// repeats of known keys, and virtual time on log lines.
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeLogger } from '../../src/logging.ts';
import { chainOrder, MIN, portal, rep, startIntake, type Harness } from '../intake/helpers.ts';
import { value } from './parse.ts';

let h: Harness;
beforeAll(async () => {
  h = await startIntake();
});
afterAll(async () => h?.close());

let seq = 0;
const retailer = () => `R-M${String(++seq).padStart(4, '0')}`;
const orders = async (labels: Record<string, string>) => value(await h.metrics(), 'nk_intake_orders_total', labels);

describe('intake request metrics', () => {
  it('labels requests by route template, method and code, and times them in a histogram', async () => {
    const accepted = await h.post(rep('T-RT-1', { retailerId: retailer() }));
    await h.get(`/orders/${accepted.body.orderNo}`);
    await h.get('/orders/NK-2026-999999');
    await h.get('/no-such-route');
    const m = await h.metrics();
    expect(value(m, 'nk_http_requests_total', { route: '/orders', method: 'POST', code: '202' })).toBeGreaterThanOrEqual(1);
    expect(value(m, 'nk_http_requests_total', { route: '/orders/:orderNo', method: 'GET', code: '200' })).toBeGreaterThanOrEqual(1);
    expect(value(m, 'nk_http_requests_total', { route: '/orders/:orderNo', method: 'GET', code: '404' })).toBeGreaterThanOrEqual(1);
    expect(value(m, 'nk_http_requests_total', { route: 'unmatched', method: 'GET', code: '404' })).toBeGreaterThanOrEqual(1);
    expect(value(m, 'nk_http_request_duration_seconds_count', { route: '/orders', method: 'POST' })).toBeGreaterThanOrEqual(1);
    expect(value(m, 'nk_http_request_duration_seconds_bucket', { route: '/orders', method: 'POST', le: '+Inf' })).toBeGreaterThanOrEqual(1);
    // No label value anywhere carries an order number or URL.
    expect(m.filter((s) => Object.values(s.labels).some((v) => /NK-\d{4}-\d+/.test(v)))).toEqual([]);
  });
});

describe('order outcome counters', () => {
  it('counts accepted, held, merged, rejected and conflict per source', async () => {
    const before = {
      repAccepted: await orders({ source: 'rep', outcome: 'accepted' }),
      repHeld: await orders({ source: 'rep', outcome: 'held' }),
      portalMerged: await orders({ source: 'portal', outcome: 'merged' }),
      repRejected: await orders({ source: 'rep', outcome: 'rejected' }),
      repConflict: await orders({ source: 'rep', outcome: 'conflict' }),
    };
    const r = retailer();
    await h.post(rep('T-OC-1', { retailerId: r })); // accepted
    await h.post(rep('T-OC-2', { retailerId: r })); // identical, new key, within 10 min: HELD
    const p = retailer();
    await h.post(portal({ retailerId: p })); // accepted
    await h.post(portal({ retailerId: p })); // double click: merged
    await h.post(rep('T-OC-3', { lines: [] })); // structurally invalid: rejected
    await h.post(rep('T-OC-1', { retailerId: r, lines: [{ productCode: 'X', quantity: 1, unitPrice: '1.00' }] })); // same key, other contents
    expect(await orders({ source: 'rep', outcome: 'accepted' })).toBe(before.repAccepted + 1);
    expect(await orders({ source: 'rep', outcome: 'held' })).toBe(before.repHeld + 1);
    expect(await orders({ source: 'portal', outcome: 'merged' })).toBe(before.portalMerged + 1);
    expect(await orders({ source: 'rep', outcome: 'rejected' })).toBe(before.repRejected + 1);
    expect(await orders({ source: 'rep', outcome: 'conflict' })).toBe(before.repConflict + 1);
  });

  it('counts a rep retry of a known key as known, not as a new order', async () => {
    const before = value(await h.metrics(), 'nk_intake_known_key_total', { source: 'rep' });
    const body = rep('T-KN-1', { retailerId: retailer() });
    await h.post(body);
    await h.advance(MIN);
    await h.post(body);
    await h.post(body);
    const m = await h.metrics();
    expect(value(m, 'nk_intake_known_key_total', { source: 'rep' })).toBe(before + 2);
  });

  it('counts a chain resend per order as known, including a stored rejection', async () => {
    const m0 = await h.metrics();
    const before = value(m0, 'nk_intake_known_key_total', { source: 'chain' });
    const acceptedBefore = value(m0, 'nk_intake_orders_total', { source: 'chain', outcome: 'accepted' });
    const batch = {
      chainId: 'CH-M',
      orders: [chainOrder('PO-M-1', { retailerId: retailer() }), chainOrder('PO-M-2', { retailerId: retailer() }), chainOrder('PO-M-3', { retailerId: retailer(), lines: [] })],
    };
    expect((await h.batch(batch)).status).toBe(200);
    expect((await h.batch(batch)).status).toBe(200);
    const m = await h.metrics();
    expect(value(m, 'nk_intake_orders_total', { source: 'chain', outcome: 'accepted' })).toBe(acceptedBefore + 2);
    expect(value(m, 'nk_intake_known_key_total', { source: 'chain' })).toBe(before + 3);
  });
});

describe('log lines', () => {
  it('carry real time and the virtual time of the shared clock', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const log = makeLogger({ service: 'test', level: 'info', clock: { now: () => Date.parse('2026-12-31T16:40:00+01:00') } }, sink);
    log.info({ orderNo: 'NK-2026-000001' }, 'order fulfilled');
    const line = JSON.parse(lines[0]!);
    expect(line).toMatchObject({ service: 'test', orderNo: 'NK-2026-000001', vtime: '2026-12-31T15:40:00.000Z', msg: 'order fulfilled' });
    expect(typeof line.time).toBe('number');
  });
});
