// Customer-service lists and the clock-driven purge of expired rep keys.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeExpiredRepKeys, startKeyPurge } from '../../src/intake/purge.ts';
import { chainOrder, count, MIN, portal, rep, setState, startIntake, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await startIntake();
});
afterAll(async () => h?.close());

describe('customer-service lists', () => {
  it('lists FAILED, HELD and DELAYED orders oldest first, filtered by source', async () => {
    const failed = await h.post(rep('T-CS-F', { retailerId: 'R-CS1' }));
    await setState(h.db, failed.body.orderNo, { state: 'FAILED', failureCode: 'DISCONTINUED_PRODUCT', failureText: 'Product discontinued' });
    const original = await h.post(portal({ retailerId: 'R-CS2' }));
    await h.advance(MIN);
    const held = await h.post(rep('T-CS-H', { retailerId: 'R-CS2' }));
    await setState(h.db, original.body.orderNo, { delayedAt: h.clock.now() });

    const failedList = await h.get('/cs/orders?state=FAILED');
    expect(failedList.body.orders).toEqual([
      expect.objectContaining({ orderNo: failed.body.orderNo, source: 'rep', clientKey: 'T-CS-F', failure: { code: 'DISCONTINUED_PRODUCT', text: 'Product discontinued' } }),
    ]);
    const heldList = await h.get('/cs/orders?state=HELD&source=rep');
    expect(heldList.body.orders).toEqual([expect.objectContaining({ orderNo: held.body.orderNo, heldOf: original.body.orderNo, repId: 'REP-01' })]);
    expect((await h.get('/cs/orders?state=HELD&source=chain')).body.orders).toEqual([]);
    const delayed = await h.get('/cs/orders?state=DELAYED');
    expect(delayed.body.orders.map((o: { orderNo: string }) => o.orderNo)).toEqual([original.body.orderNo]);
    expect((await h.get('/cs/orders?state=FULFILLED')).status).toBe(400);
  });
});

describe('rep key purge (96 h)', () => {
  it('keeps a rep key at 95:59 h, purges it after 96 h, and never purges chain keys', async () => {
    const before = h.clock.now();
    await h.post(rep('T-PURGE-1', { retailerId: 'R-P1' }));
    await h.batch({ chainId: 'CH-1', orders: [chainOrder('PO-PURGE-1', { retailerId: 'R-P2' })] });
    await purgeExpiredRepKeys(h.db.pool, before + 95 * 60 * MIN + 59 * MIN);
    expect(await count(h.db, 'idempotency_keys', `scope = 'rep' AND key LIKE '%T-PURGE-1%'`)).toBe(1);
    expect(await purgeExpiredRepKeys(h.db.pool, before + 96 * 60 * MIN + MIN)).toBeGreaterThanOrEqual(1);
    expect(await count(h.db, 'idempotency_keys', `scope = 'rep' AND key LIKE '%T-PURGE-1%'`)).toBe(0);
    expect(await count(h.db, 'idempotency_keys', `scope = 'chain' AND key LIKE '%PO-PURGE-1%'`)).toBe(1);
  });

  it('runs on the clock', async () => {
    await h.post(rep('T-PURGE-2', { retailerId: 'R-P3' }));
    const stop = startKeyPurge(h.db.pool, h.clock, 60 * MIN, { info: () => {}, error: () => {} });
    await h.advance(97 * 60 * MIN);
    await new Promise((r) => setTimeout(r, 50)); // let the last DELETE finish
    stop();
    expect(await count(h.db, 'idempotency_keys', `scope = 'rep' AND key LIKE '%T-PURGE-2%'`)).toBe(0);
  });
});
