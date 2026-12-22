// DB gauges: oldest unconfirmed age (virtual, HELD excluded, released orders from their release),
// open orders by state, and the invariant (0 on a correct database, 1 per planted violation).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { flagDelayed } from '../../src/worker/delayed.ts';
import { recordFulfilled } from '../../src/worker/store.ts';
import { MIN, rep, startIntake, type Harness } from '../intake/helpers.ts';
import { value, type Sample } from './parse.ts';

let h: Harness;
beforeAll(async () => {
  h = await startIntake();
});
afterAll(async () => h?.close());
beforeEach(async () => {
  await h.db.pool.query('TRUNCATE orders, order_lines, outbox, idempotency_keys');
});

let seq = 0;
const accept = async (retailerId = `R-G${String(++seq).padStart(4, '0')}`, key = `T-G-${seq}`) => {
  const res = await h.post(rep(key, { retailerId }));
  expect(res.status).toBe(202);
  return res.body.orderNo as string;
};
const oldest = (m: Sample[]) => value(m, 'nk_oldest_unconfirmed_age_seconds');
const open = (m: Sample[], state: string) => value(m, 'nk_orders_open', { state });
const violations = (m: Sample[]) => m.filter((s) => s.name === 'nk_invariant_violations').reduce((a, s) => a + s.value, 0);

describe('oldest unconfirmed order', () => {
  it('is 0 with no open orders, then the virtual age of the oldest open order', async () => {
    expect(oldest(await h.metrics())).toBe(0);
    await accept();
    await h.advance(4 * MIN);
    await accept();
    const m = await h.metrics();
    expect(oldest(m)).toBe(240);
    expect(open(m, 'ACCEPTED')).toBe(2);
    expect(value(m, 'nk_virtual_time_seconds')).toBe(h.clock.now() / 1000);
    expect(value(m, 'nk_db_gauges_ok')).toBe(1);
  });

  it('ignores finished orders and HELD orders', async () => {
    const r = 'R-GHELD';
    const first = await accept(r, 'T-H-1');
    await h.advance(MIN);
    const held = await h.post(rep('T-H-2', { retailerId: r }));
    expect(held.body.state).toBe('HELD');
    await recordFulfilled(h.db.pool, first, h.clock.now(), '201');
    await h.advance(20 * MIN);
    const m = await h.metrics();
    expect(oldest(m)).toBe(0);
    expect(open(m, 'HELD')).toBe(1);
    expect(open(m, 'ACCEPTED')).toBe(0);
    expect(violations(m)).toBe(0);
  });

  it('counts a released HELD order from its release, not its acceptance', async () => {
    const r = 'R-GREL';
    const first = await accept(r, 'T-R-1');
    await h.advance(MIN);
    const held = await h.post(rep('T-R-2', { retailerId: r }));
    await recordFulfilled(h.db.pool, first, h.clock.now(), '201');
    await h.advance(30 * MIN);
    const res = await h.app.inject({ method: 'POST', url: `/cs/orders/${held.body.orderNo}/release` });
    expect(res.statusCode).toBe(200);
    await h.advance(2 * MIN);
    const m = await h.metrics();
    expect(oldest(m)).toBe(120);
    expect(open(m, 'ACCEPTED')).toBe(1);
  });

  it('moves a flagged order from ACCEPTED to DELAYED', async () => {
    await accept();
    await h.advance(10 * MIN);
    await flagDelayed(h.db.pool, h.clock.now(), 10 * MIN);
    const m = await h.metrics();
    expect(open(m, 'DELAYED')).toBe(1);
    expect(open(m, 'ACCEPTED')).toBe(0);
    expect(oldest(m)).toBe(600);
  });
});

describe('invariant: accepted orders in no valid state', () => {
  it('is 0 on a correct database with every kind of state', async () => {
    const r = 'R-GINV';
    const a = await accept(r, 'T-I-1');
    await h.advance(MIN);
    await h.post(rep('T-I-2', { retailerId: r })); // HELD
    await accept();
    await recordFulfilled(h.db.pool, a, h.clock.now(), '201');
    const m = await h.metrics();
    for (const kind of ['open_without_outbox', 'held_with_outbox', 'finished_with_outbox']) expect(value(m, 'nk_invariant_violations', { kind })).toBe(0);
  });

  it('reports an open order without an open outbox row', async () => {
    const no = await accept();
    await h.db.pool.query('DELETE FROM outbox WHERE order_no = $1', [no]);
    expect(value(await h.metrics(), 'nk_invariant_violations', { kind: 'open_without_outbox' })).toBe(1);
  });

  it('reports a HELD order with an open outbox row', async () => {
    const r = 'R-GINV2';
    await accept(r, 'T-J-1');
    const held = await h.post(rep('T-J-2', { retailerId: r }));
    await h.db.pool.query(
      `INSERT INTO outbox (order_no, created_at, next_attempt_at, priority_at) VALUES ($1, $2, $2, $2)`,
      [held.body.orderNo, new Date(h.clock.now())],
    );
    expect(value(await h.metrics(), 'nk_invariant_violations', { kind: 'held_with_outbox' })).toBe(1);
  });

  it('reports a finished order with an open outbox row', async () => {
    const no = await accept();
    await h.db.pool.query(`UPDATE orders SET state = 'FULFILLED', fulfilled_at = accepted_at WHERE order_no = $1`, [no]);
    expect(value(await h.metrics(), 'nk_invariant_violations', { kind: 'finished_with_outbox' })).toBe(1);
  });

  it('never shows a transient violation while orders are accepted and fulfilled concurrently', async () => {
    let stop = false;
    const seen: number[] = [];
    const scraper = (async () => {
      while (!stop) seen.push(violations(await h.metrics()));
    })();
    await Promise.all(
      Array.from({ length: 60 }, async (_, i) => {
        const res = await h.post(rep(`T-C-${i}`, { retailerId: `R-GC${i}` }));
        await recordFulfilled(h.db.pool, res.body.orderNo, h.clock.now(), '201');
      }),
    );
    stop = true;
    await scraper;
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.every((v) => v === 0)).toBe(true);
  });
});

describe('database unreachable', () => {
  it('drops the gauges and reports nk_db_gauges_ok 0 instead of failing the scrape', async () => {
    const config = { ...h.config, metrics: { dbTimeoutMs: 1 } };
    const { buildIntake } = await import('../../src/intake/app.ts');
    const { parseMetrics } = await import('./parse.ts');
    const broken = { query: async () => Promise.reject(new Error('down')), connect: async () => Promise.reject(new Error('down')) } as never;
    const app = buildIntake({ config, pool: broken, clock: h.clock });
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    const m = parseMetrics(res.body);
    expect(value(m, 'nk_db_gauges_ok')).toBe(0);
    expect(value(m, 'nk_oldest_unconfirmed_age_seconds')).toBeNaN();
    expect(m.some((s) => s.name === 'nk_orders_open' || s.name === 'nk_invariant_violations')).toBe(false);
    await app.close();
  });
});
