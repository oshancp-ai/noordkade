// Chain batches: one transaction and one result per order, stored outcomes on resend, 503 for
// temporary failures (never "rejected"), and the raised body limit.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chainOrder, count, lines, MIN, startIntake, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await startIntake();
});
afterAll(async () => h?.close());

let seq = 0;
const po = () => `PO-${String(++seq).padStart(6, '0')}`;
const outlets = (n: number) => Array.from({ length: n }, (_, i) => `R-C${String(seq * 100 + i).padStart(6, '0')}`);

function batchOf(n: number, over: (i: number) => Record<string, unknown> = () => ({})) {
  const retailers = outlets(n);
  return { chainId: 'CH-1', orders: Array.from({ length: n }, (_, i) => chainOrder(po(), { retailerId: retailers[i], ...over(i) })) };
}

describe('chain batches', () => {
  it('answers one result per order in request order, each accepted with its order number', async () => {
    const body = batchOf(5);
    const res = await h.batch(body);
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(5);
    res.body.results.forEach((r: any, i: number) => {
      expect(r).toEqual({ poNumber: body.orders[i]!.poNumber, retailerId: body.orders[i]!.retailerId, outcome: 'accepted', orderNo: expect.any(String), state: 'ACCEPTED' });
    });
    const { rows } = await h.db.pool.query(`SELECT client_ref FROM orders WHERE order_no = $1`, [res.body.results[0].orderNo]);
    expect(rows[0].client_ref).toBe(body.orders[0]!.clientRef);
  });

  it('one invalid order does not block the other 49', async () => {
    const body = batchOf(50, (i) => (i === 17 ? { lines: [{ productCode: '', quantity: 1, unitPrice: '1.00' }] } : {}));
    const res = await h.batch(body);
    expect(res.status).toBe(200);
    const outcomes = res.body.results.map((r: any) => r.outcome);
    expect(outcomes.filter((o: string) => o === 'accepted')).toHaveLength(49);
    expect(res.body.results[17]).toEqual({ poNumber: body.orders[17]!.poNumber, retailerId: body.orders[17]!.retailerId, outcome: 'rejected', reasons: ['line 1: product code is missing'] });
  });

  it('a resent batch returns identical per-PO results, rejections included, with no new orders', async () => {
    const body = batchOf(10, (i) => (i === 3 ? { lines: [] } : {}));
    const first = await h.batch(body);
    const ordersBefore = await count(h.db, 'orders');
    await h.advance(2 * MIN);
    const resend = await h.batch(body);
    expect(resend).toEqual(first);
    expect(await count(h.db, 'orders')).toBe(ordersBefore);
    await h.advance(16 * 60 * MIN); // manual resend next morning (A9)
    expect(await h.batch(body)).toEqual(first);
  });

  it('the same batch resent concurrently 5 times gives one order per PO', async () => {
    const body = batchOf(20);
    const answers = await Promise.all(Array.from({ length: 5 }, () => h.batch(body)));
    for (const a of answers) expect(a.body.results.map((r: any) => r.orderNo)).toEqual(answers[0]!.body.results.map((r: any) => r.orderNo));
    expect(await count(h.db, 'orders', `client_key = ANY($1)`, [body.orders.map((o) => o.poNumber)])).toBe(20);
    expect(await count(h.db, 'outbox', `order_no = ANY($1)`, [answers[0]!.body.results.map((r: any) => r.orderNo)])).toBe(20);
  });

  it('the same PO twice in one batch is one order; both results carry its number', async () => {
    const o = chainOrder(po(), { retailerId: outlets(1)[0] });
    const res = await h.batch({ chainId: 'CH-1', orders: [o, o] });
    expect(res.body.results[0].orderNo).toBe(res.body.results[1].orderNo);
    expect(await count(h.db, 'orders', `client_key = $1`, [o.poNumber])).toBe(1);
  });

  it('the same PO at two retailers stays two orders', async () => {
    const number = po();
    const [r1, r2] = outlets(2);
    const res = await h.batch({ chainId: 'CH-1', orders: [chainOrder(number, { retailerId: r1 }), chainOrder(number, { retailerId: r2 })] });
    expect(res.body.results.map((r: any) => r.outcome)).toEqual(['accepted', 'accepted']);
    expect(res.body.results[0].orderNo).not.toBe(res.body.results[1].orderNo);
  });

  it('a PO reused with different contents is rejected and the stored outcome stays', async () => {
    const o = chainOrder(po(), { retailerId: outlets(1)[0] });
    const first = await h.batch({ chainId: 'CH-1', orders: [o] });
    const changed = await h.batch({ chainId: 'CH-1', orders: [{ ...o, lines: lines(4) }] });
    expect(changed.body.results[0]).toMatchObject({ outcome: 'rejected', reasons: [expect.stringMatching(/already used with different contents/)] });
    expect(await h.batch({ chainId: 'CH-1', orders: [o] })).toEqual(first);
  });

  it('a corrected order with a new PO within 10 minutes of an identical one is HELD (5a), never merged', async () => {
    const retailerId = outlets(1)[0];
    const a = await h.batch({ chainId: 'CH-1', orders: [chainOrder(po(), { retailerId })] });
    const b = await h.batch({ chainId: 'CH-1', orders: [chainOrder(po(), { retailerId })] });
    expect(b.body.results[0]).toMatchObject({ outcome: 'accepted', state: 'HELD' });
    expect(b.body.results[0].orderNo).not.toBe(a.body.results[0].orderNo);
  });

  it('a forced temporary failure on order 30 commits 1-29, answers 503, and the resend completes all 50 without duplicates', async () => {
    const body = batchOf(50);
    const po30 = body.orders[29]!.poNumber;
    let failures = 0;
    h.faults.beforeCommit = (input) => {
      if (input.clientKey === po30) {
        failures++;
        throw Object.assign(new Error('simulated connection failure'), { code: '08006' });
      }
    };
    const first = await h.batch(body);
    h.faults.beforeCommit = undefined;
    expect(first).toEqual({ status: 503, body: { error: 'TEMPORARILY_UNAVAILABLE' } });
    expect(failures).toBe(1 + h.config.intake.batchInternalRetries);
    const pos = body.orders.map((o) => o.poNumber);
    const committed = await h.db.pool.query<{ client_key: string; order_no: string }>(`SELECT client_key, order_no FROM orders WHERE client_key = ANY($1)`, [pos]);
    expect(committed.rows.map((r) => r.client_key).sort()).toEqual(pos.slice(0, 29).sort());

    await h.advance(2 * MIN);
    const resend = await h.batch(body);
    expect(resend.status).toBe(200);
    expect(resend.body.results.every((r: any) => r.outcome === 'accepted')).toBe(true);
    const before = new Map(committed.rows.map((r) => [r.client_key, r.order_no]));
    resend.body.results.slice(0, 29).forEach((r: any, i: number) => expect(r.orderNo).toBe(before.get(pos[i]!)));
    expect(await count(h.db, 'orders', `client_key = ANY($1)`, [pos])).toBe(50);
    expect(await count(h.db, 'outbox', `order_no IN (SELECT order_no FROM orders WHERE client_key = ANY($1))`, [pos])).toBe(50);
  });

  it('never answers "rejected" for an unexpected error: the batch gets 503', async () => {
    const body = batchOf(3);
    h.faults.beforeCommit = (input) => {
      if (input.clientKey === body.orders[1]!.poNumber) throw new Error('a bug');
    };
    const res = await h.batch(body);
    h.faults.beforeCommit = undefined;
    expect(res.status).toBe(503);
  });

  it('answers 503 at BATCH_DEADLINE_MS when an order stalls; the late commit is returned unchanged on the resend', async () => {
    const body = batchOf(4);
    const stalled = body.orders[2]!.poNumber;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.faults.beforeCommit = async (input) => {
      if (input.clientKey === stalled) await gate; // the transaction hangs (e.g. a lock wait)
    };
    const pending = h.batch(body);
    while (h.source.pending() === 0) await new Promise((r) => setImmediate(r)); // deadline timer armed
    await h.advance(h.config.intake.batchDeadlineMs);
    expect(await pending).toEqual({ status: 503, body: { error: 'TEMPORARILY_UNAVAILABLE' } });
    release();
    h.faults.beforeCommit = undefined;
    await new Promise((r) => setTimeout(r, 50)); // let the stalled transaction commit
    const resend = await h.batch(body);
    expect(resend.status).toBe(200);
    expect(await count(h.db, 'orders', `client_key = ANY($1)`, [body.orders.map((o) => o.poNumber)])).toBe(4);
  });

  it('rejects a malformed envelope as a whole (400)', async () => {
    expect((await h.batch({ chainId: 'CH-1', orders: [] })).status).toBe(400);
    expect((await h.batch({ orders: [chainOrder(po())] })).status).toBe(400);
  });
});

describe('body limit', () => {
  it('accepts the largest stated batch: 50 orders of 500 lines (~2 MB), above Fastify\'s 1 MiB default', async () => {
    const body = batchOf(50, (i) => ({ lines: lines(500, i) }));
    const size = Buffer.byteLength(JSON.stringify(body));
    expect(size).toBeGreaterThan(1024 * 1024);
    const res = await h.batch(body);
    expect(res.status).toBe(200);
    expect(res.body.results.every((r: any) => r.outcome === 'accepted')).toBe(true);
    expect(await count(h.db, 'order_lines', `order_no = $1`, [res.body.results[0].orderNo])).toBe(500);
  });

  it('answers 413 above INTAKE_BODY_LIMIT_BYTES', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/chain-batches',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ chainId: 'CH-1', orders: [], pad: 'x'.repeat(h.config.intake.bodyLimitBytes) }),
    });
    expect(res.statusCode).toBe(413);
    expect(JSON.parse(res.body).error).toBe('PAYLOAD_TOO_LARGE');
  });
});
