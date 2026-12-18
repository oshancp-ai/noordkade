// Hold rule (5a, 5b, 5c), genuine top-ups and re-entries after FAILED, including concurrent
// requests and a re-entry racing the original becoming FULFILLED.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { count, MIN, portal, rep, setState, startIntake, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await startIntake();
});
afterAll(async () => h?.close());

let retailerSeq = 0;
const freshRetailer = () => `R-H${String(++retailerSeq).padStart(4, '0')}`;

async function orderRow(orderNo: string) {
  const { rows } = await h.db.pool.query('SELECT state, held_of FROM orders WHERE order_no = $1', [orderNo]);
  return rows[0] as { state: string; held_of: string | null };
}

describe('hold rule', () => {
  it('5a: an identical keyed order with a new key within 10 minutes is HELD, with heldOf and no outbox entry', async () => {
    const retailerId = freshRetailer();
    const original = await h.post(rep('T-5A-1', { retailerId }));
    await h.advance(4 * MIN);
    const again = await h.post(rep('T-5A-2', { retailerId }));
    expect(again.status).toBe(202);
    expect(again.body).toEqual({
      orderNo: expect.any(String),
      state: 'HELD',
      statusText: `On hold: this may repeat order ${original.body.orderNo}. Customer service will contact you`,
    });
    expect(await orderRow(again.body.orderNo)).toEqual({ state: 'HELD', held_of: original.body.orderNo });
    expect(await count(h.db, 'outbox', 'order_no = $1', [again.body.orderNo])).toBe(0);
    // The held order's own key returns the held order on a retry.
    expect((await h.post(rep('T-5A-2', { retailerId }))).body.orderNo).toBe(again.body.orderNo);
  });

  it('5a concurrent: 10 identical orders under 10 different keys at once give one accepted and nine HELD', async () => {
    const retailerId = freshRetailer();
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => h.post(rep(`T-5A-C${i}`, { retailerId }))));
    const states = answers.map((a) => a.body.state).sort();
    expect(states).toEqual(['ACCEPTED', ...new Array(9).fill('HELD')]);
    expect(await count(h.db, 'outbox', 'order_no IN (SELECT order_no FROM orders WHERE retailer_id = $1)', [retailerId])).toBe(1);
  });

  it('5a: a keyed order identical to a portal order within 10 minutes is HELD (no key = a different key)', async () => {
    const retailerId = freshRetailer();
    await h.post(portal({ retailerId }));
    await h.advance(MIN);
    expect((await h.post(rep('T-AFTER-PORTAL', { retailerId }))).body.state).toBe('HELD');
  });

  it('5b: an identical order while the original is DELAYED is HELD (keyed and portal)', async () => {
    const retailerId = freshRetailer();
    const original = await h.post(rep('T-5B-1', { retailerId }));
    await h.advance(10 * MIN);
    await setState(h.db, original.body.orderNo, { delayedAt: h.clock.now() });
    await h.advance(5 * MIN);
    const reentry = await h.post(rep('T-5B-2', { retailerId }));
    expect(reentry.body.state).toBe('HELD');
    expect(await orderRow(reentry.body.orderNo)).toEqual({ state: 'HELD', held_of: original.body.orderNo });
    const portalReentry = await h.post(portal({ retailerId }));
    expect(portalReentry.body.state).toBe('HELD');
    expect(await orderRow(portalReentry.body.orderNo)).toMatchObject({ held_of: original.body.orderNo });
  });

  it('5b concurrent: 10 re-entries of a DELAYED order at once are all HELD, none sent', async () => {
    const retailerId = freshRetailer();
    const original = await h.post(rep('T-5B-C', { retailerId }));
    await h.advance(11 * MIN);
    await setState(h.db, original.body.orderNo, { delayedAt: h.clock.now() });
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => h.post(rep(`T-5B-C${i}`, { retailerId }))));
    expect(answers.every((a) => a.body.state === 'HELD')).toBe(true);
    expect(await count(h.db, 'outbox', 'order_no IN (SELECT order_no FROM orders WHERE retailer_id = $1)', [retailerId])).toBe(1);
  });

  it('5c: a re-entry after the DELAYED original was fulfilled (within 96 h) is HELD', async () => {
    const retailerId = freshRetailer();
    const original = await h.post(rep('T-5C-1', { retailerId }));
    await h.advance(10 * MIN);
    await setState(h.db, original.body.orderNo, { delayedAt: h.clock.now() });
    await h.advance(20 * MIN);
    await setState(h.db, original.body.orderNo, { state: 'FULFILLED', fulfilledAt: h.clock.now() });
    await h.advance(60 * MIN);
    expect((await h.post(rep('T-5C-2', { retailerId }))).body.state).toBe('HELD');
  });

  it('a re-entry racing the DELAYED original becoming FULFILLED is HELD every time (50 races)', async () => {
    const pairs: Array<{ retailerId: string; orderNo: string }> = [];
    for (let i = 0; i < 50; i++) {
      const retailerId = freshRetailer();
      const original = await h.post(rep(`T-RACE-O${i}`, { retailerId }));
      pairs.push({ retailerId, orderNo: original.body.orderNo });
    }
    await h.advance(10 * MIN);
    for (const p of pairs) await setState(h.db, p.orderNo, { delayedAt: h.clock.now() });
    await h.advance(2 * MIN);

    const results = await Promise.all(
      pairs.map(async (p, i) => {
        // Stand-in for the relay (Step 3): records the warehouse's 2xx in its own transaction.
        const relay = h.db.pool.query(`UPDATE orders SET state = 'FULFILLED', fulfilled_at = $2 WHERE order_no = $1`, [p.orderNo, new Date(h.clock.now())]);
        const reentry = h.post(rep(`T-RACE-R${i}`, { retailerId: p.retailerId }));
        const [, answer] = await Promise.all([relay, reentry]);
        return answer.body.state as string;
      }),
    );
    expect(results).toEqual(new Array(50).fill('HELD'));
    for (const p of pairs) expect((await orderRow(p.orderNo)).state).toBe('FULFILLED');
  });
});

describe('orders that must go through', () => {
  it('a genuine identical top-up more than 10 minutes after a normally fulfilled order is accepted and sent', async () => {
    const retailerId = freshRetailer();
    const original = await h.post(rep('T-TOPUP-1', { retailerId }));
    await h.advance(9_000);
    await setState(h.db, original.body.orderNo, { state: 'FULFILLED', fulfilledAt: h.clock.now() });
    await h.advance(10 * MIN);
    const topUp = await h.post(rep('T-TOPUP-2', { retailerId }));
    expect(topUp.body.state).toBe('ACCEPTED');
    expect(await count(h.db, 'outbox', 'order_no = $1', [topUp.body.orderNo])).toBe(1);
  });

  it('an identical re-entry after a FAILED original is accepted (keyed, and portal within 10 minutes)', async () => {
    const retailerId = freshRetailer();
    const original = await h.post(rep('T-FAILED-1', { retailerId }));
    await h.advance(10_000);
    await setState(h.db, original.body.orderNo, { state: 'FAILED', failureCode: 'PRICE_MISMATCH', failureText: 'Price differs' });
    await h.advance(MIN);
    const reentry = await h.post(rep('T-FAILED-2', { retailerId }));
    expect(reentry.body.state).toBe('ACCEPTED');
    expect(reentry.body.orderNo).not.toBe(original.body.orderNo);

    const r2 = freshRetailer();
    const p1 = await h.post(portal({ retailerId: r2 }));
    await setState(h.db, p1.body.orderNo, { state: 'FAILED', failureCode: 'UNKNOWN_PRODUCT', failureText: 'Unknown product' });
    const p2 = await h.post(portal({ retailerId: r2 }));
    expect(p2.body.orderNo).not.toBe(p1.body.orderNo);
    expect(p2.body.state).toBe('ACCEPTED');
  });

  it('an identical order after a CLOSED_DUPLICATE is not held because of the closed one', async () => {
    const retailerId = freshRetailer();
    const original = await h.post(rep('T-CLOSED-1', { retailerId }));
    await setState(h.db, original.body.orderNo, { state: 'CLOSED_DUPLICATE' });
    await h.advance(MIN);
    expect((await h.post(rep('T-CLOSED-2', { retailerId }))).body.state).toBe('ACCEPTED');
  });
});
