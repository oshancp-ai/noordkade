// Single orders (reps' app, portal): keys, conflicts, double clicks, the 10-minute rule and
// the status endpoints. Real Postgres; virtual time moved exactly.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { count, MIN, portal, rep, lines, startIntake, type Harness, setState } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await startIntake();
});
afterAll(async () => h?.close());

let retailerSeq = 0;
const freshRetailer = () => `R-S${String(++retailerSeq).padStart(4, '0')}`;

describe('POST /orders: answers and storage', () => {
  it('accepts an order with 202, its order number and status text, and commits order + lines + outbox entry', async () => {
    const res = await h.post(rep('T-ACCEPT-1', { retailerId: freshRetailer() }), 'L-1');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ orderNo: expect.stringMatching(/^NK-2026-\d{6}$/), state: 'ACCEPTED', statusText: 'Received, being sent to the warehouse' });
    const no = res.body.orderNo;
    expect(await count(h.db, 'orders', 'order_no = $1 AND client_ref = $2 AND state = $3', [no, 'L-1', 'RECEIVED'])).toBe(1);
    expect(await count(h.db, 'order_lines', 'order_no = $1', [no])).toBe(3);
    expect(await count(h.db, 'outbox', 'order_no = $1', [no])).toBe(1);
  });

  it('keeps unit prices exactly as sent and the tablet time apart from accepted_at', async () => {
    const res = await h.post(rep('T-PRICE-1', { retailerId: freshRetailer(), lines: [{ productCode: 'NK-1', quantity: 1, unitPrice: '4.30', promotionCode: null }] }));
    const { rows } = await h.db.pool.query(
      `SELECT l.unit_price::text AS price, o.client_created_at, o.accepted_at FROM orders o JOIN order_lines l USING (order_no) WHERE o.order_no = $1`,
      [res.body.orderNo],
    );
    expect(rows[0].price).toBe('4.30');
    expect(rows[0].client_created_at.toISOString()).toBe('2026-12-31T14:58:00.000Z');
    expect(rows[0].accepted_at.getTime()).toBe(h.clock.now());
  });

  it('rejects a structurally invalid order with 400 and reasons, storing nothing', async () => {
    const before = await count(h.db, 'orders');
    const res = await h.post(rep('T-BAD-1', { lines: [{ productCode: 'NK-1', quantity: 0, unitPrice: '1.00' }] }));
    expect(res).toEqual({ status: 400, body: { error: 'VALIDATION', reasons: ['line 1: quantity must be a positive integer'] } });
    expect(await count(h.db, 'orders')).toBe(before);
  });

  it('accepts a legitimate 500-line order', async () => {
    const res = await h.post(rep('T-500', { retailerId: freshRetailer(), lines: lines(500) }));
    expect(res.status).toBe(202);
  });
});

describe('rep key (rep, tablet order ID)', () => {
  it('a sequential retry returns the stored outcome unchanged: one order, one outbox entry', async () => {
    const body = rep('T-SEQ-1', { retailerId: freshRetailer() });
    const first = await h.post(body);
    await h.advance(MIN);
    const retry = await h.post(body);
    expect(retry).toEqual(first);
    expect(await count(h.db, 'orders', 'order_no = $1', [first.body.orderNo])).toBe(1);
    expect(await count(h.db, 'orders', `rep_id = 'REP-01' AND client_key = 'T-SEQ-1'`)).toBe(1);
  });

  it('20 concurrent requests with the same key give one order and the same order number in every answer', async () => {
    const body = rep('T-CONC-1', { retailerId: freshRetailer() });
    const answers = await Promise.all(Array.from({ length: 20 }, () => h.post(body)));
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([202]));
    expect(new Set(answers.map((a) => a.body.orderNo)).size).toBe(1);
    expect(await count(h.db, 'orders', `client_key = 'T-CONC-1'`)).toBe(1);
    expect(await count(h.db, 'outbox', 'order_no = $1', [answers[0]!.body.orderNo])).toBe(1);
  });

  it('same key with different contents is a conflict (409) and the stored outcome is unchanged', async () => {
    const retailerId = freshRetailer();
    const first = await h.post(rep('T-CONFLICT-1', { retailerId }));
    const other = await h.post(rep('T-CONFLICT-1', { retailerId, lines: lines(4) }));
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ error: 'KEY_CONFLICT', orderNo: first.body.orderNo });
    expect(await h.post(rep('T-CONFLICT-1', { retailerId }))).toEqual(first);
  });

  it('the same tablet order ID from two reps is two orders', async () => {
    const a = await h.post(rep('T-SHARED', { retailerId: freshRetailer(), repId: 'REP-A' }));
    const b = await h.post(rep('T-SHARED', { retailerId: freshRetailer(), repId: 'REP-B' }));
    expect(a.body.orderNo).not.toBe(b.body.orderNo);
  });

  it('a tablet replay 3 days later (lost answer) returns the stored outcome', async () => {
    const body = rep('T-REPLAY-3D', { retailerId: freshRetailer() });
    const first = await h.post(body);
    await h.advance(3 * 24 * 60 * MIN);
    const replay = await h.post(body);
    expect(replay.body.orderNo).toBe(first.body.orderNo);
  });
});

describe('portal (no key): double click and the 10-minute rule', () => {
  it('a sequential double click is one order', async () => {
    const body = portal({ retailerId: freshRetailer() });
    const a = await h.post(body, 'L-P1');
    await h.advance(3_000);
    const b = await h.post(body, 'L-P1');
    expect(b.body.orderNo).toBe(a.body.orderNo);
    expect(await count(h.db, 'orders', 'retailer_id = $1', [body.retailerId])).toBe(1);
  });

  it('10 concurrent clicks are one order', async () => {
    const body = portal({ retailerId: freshRetailer() });
    const answers = await Promise.all(Array.from({ length: 10 }, () => h.post(body)));
    expect(new Set(answers.map((a) => a.body.orderNo)).size).toBe(1);
    expect(await count(h.db, 'orders', 'retailer_id = $1', [body.retailerId])).toBe(1);
    expect(await count(h.db, 'outbox', 'order_no = $1', [answers[0]!.body.orderNo])).toBe(1);
  });

  it('a re-click at 9:59 is still the first order', async () => {
    const body = portal({ retailerId: freshRetailer() });
    const a = await h.post(body);
    await h.advance(9 * MIN + 59_000);
    expect((await h.post(body)).body.orderNo).toBe(a.body.orderNo);
  });

  it('an identical portal order after 10:01, the first already fulfilled normally, is a new order', async () => {
    const body = portal({ retailerId: freshRetailer() });
    const a = await h.post(body);
    await setState(h.db, a.body.orderNo, { state: 'FULFILLED', fulfilledAt: h.clock.now() + 10_000 });
    await h.advance(10 * MIN + 1_000);
    const b = await h.post(body);
    expect(b.status).toBe(202);
    expect(b.body.orderNo).not.toBe(a.body.orderNo);
    expect(b.body.state).toBe('ACCEPTED');
  });

  it('a portal order identical to a rep order within 10 minutes is that order (rule 4, any source)', async () => {
    const retailerId = freshRetailer();
    const r = await h.post(rep('T-ANY-SOURCE', { retailerId }));
    await h.advance(2 * MIN);
    const p = await h.post(portal({ retailerId }));
    expect(p.body.orderNo).toBe(r.body.orderNo);
  });
});

describe('status endpoints', () => {
  it('GET /orders/:orderNo shows the state and text; 404 for an unknown number', async () => {
    const a = await h.post(rep('T-STATUS-1', { retailerId: freshRetailer() }));
    const res = await h.get(`/orders/${a.body.orderNo}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ orderNo: a.body.orderNo, state: 'ACCEPTED', retailerId: expect.any(String), acceptedAt: expect.any(String) });
    expect((await h.get('/orders/NK-2026-999999')).status).toBe(404);
  });

  it('shows DELAYED once flagged, then FAILED with the warehouse reason', async () => {
    const a = await h.post(rep('T-STATUS-2', { retailerId: freshRetailer() }));
    await setState(h.db, a.body.orderNo, { delayedAt: h.clock.now() });
    expect((await h.get(`/orders/${a.body.orderNo}`)).body.state).toBe('DELAYED');
    await setState(h.db, a.body.orderNo, { state: 'FAILED', failureCode: 'PRICE_MISMATCH', failureText: 'Unit price does not match the price list' });
    expect((await h.get(`/orders/${a.body.orderNo}`)).body).toMatchObject({
      state: 'FAILED',
      failure: { code: 'PRICE_MISMATCH', text: 'Unit price does not match the price list' },
      statusText: 'Failed: Unit price does not match the price list. Enter a corrected order if you still need the goods',
    });
  });

  it('lists a retailer\'s and a rep\'s orders newest first', async () => {
    const retailerId = freshRetailer();
    const first = await h.post(rep('T-LIST-1', { retailerId, repId: 'REP-LIST' }));
    await h.advance(1_000);
    const second = await h.post(rep('T-LIST-2', { retailerId, repId: 'REP-LIST', lines: lines(2) }));
    const byRetailer = await h.get(`/orders?retailer=${retailerId}`);
    expect(byRetailer.body.orders.map((o: { orderNo: string }) => o.orderNo)).toEqual([second.body.orderNo, first.body.orderNo]);
    const byRep = await h.get('/orders?rep=REP-LIST');
    expect(byRep.body.orders).toHaveLength(2);
    expect((await h.get('/orders')).status).toBe(400);
  });
});
