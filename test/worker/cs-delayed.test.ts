// DELAYED flag (10 minutes after the order's clock starts), customer-service release and close
// of HELD orders, and the ops commands. Exact virtual time (fake source, speed 1).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { flagDelayed, startDelayedSweep } from '../../src/worker/delayed.ts';
import { listDelayed, replayDelayed } from '../../tools/ops/commands.ts';
import { count, MIN, rep, startIntake, type Harness } from '../intake/helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await startIntake();
});
afterAll(async () => h?.close());

let seq = 0;
const fresh = () => `R-D${String(++seq).padStart(4, '0')}`;
const release = (no: string) => h.app.inject({ method: 'POST', url: `/cs/orders/${no}/release` });
const close = (no: string) => h.app.inject({ method: 'POST', url: `/cs/orders/${no}/close` });

async function heldPair() {
  const retailerId = fresh();
  const original = await h.post(rep(`T-${retailerId}-1`, { retailerId }));
  const held = await h.post(rep(`T-${retailerId}-2`, { retailerId }));
  expect(held.body.state).toBe('HELD');
  return { original: original.body.orderNo as string, held: held.body.orderNo as string };
}

describe('DELAYED flag', () => {
  it('is set 10 minutes after acceptance (not at 9:59), and the status text changes; retries continue', async () => {
    const a = await h.post(rep('T-DL-1', { retailerId: fresh() }));
    const acceptedAt = h.clock.now();
    expect(await flagDelayed(h.db.pool, acceptedAt + 9 * MIN + 59_000, h.config.delayedAfterMs)).toEqual([]);
    const flagged = await flagDelayed(h.db.pool, acceptedAt + 10 * MIN, h.config.delayedAfterMs);
    expect(flagged.map((f) => f.orderNo)).toContain(a.body.orderNo);
    const status = await h.get(`/orders/${a.body.orderNo}`);
    expect(status.body.state).toBe('DELAYED');
    expect(status.body.statusText).toBe('Delayed: the warehouse is not reachable. We will still deliver this order. Do not enter it again');
    expect(await count(h.db, 'outbox', 'order_no = $1 AND done_at IS NULL', [a.body.orderNo])).toBe(1);
  });

  it('the sweep runs on the clock and flags within one interval after 10:00', async () => {
    const a = await h.post(rep('T-DL-2', { retailerId: fresh() }));
    const stop = startDelayedSweep(h.db.pool, h.clock, h.config.relay.delayedSweepIntervalMs, h.config.delayedAfterMs, { warn: () => {}, error: () => {} });
    await h.advance(9 * MIN + 55_000);
    expect((await h.get(`/orders/${a.body.orderNo}`)).body.state).toBe('ACCEPTED');
    await h.advance(15_000 + 1_000); // 10:11
    await new Promise((r) => setTimeout(r, 30));
    stop();
    expect((await h.get(`/orders/${a.body.orderNo}`)).body.state).toBe('DELAYED');
  });

  it('a released HELD order counts from its release, not from its acceptance', async () => {
    const { held } = await heldPair();
    await h.advance(30 * MIN); // waited on purpose for customer service
    expect((await release(held)).statusCode).toBe(200);
    const releasedAt = h.clock.now();
    expect((await flagDelayed(h.db.pool, releasedAt + 9 * MIN, h.config.delayedAfterMs)).map((f) => f.orderNo)).not.toContain(held);
    expect((await flagDelayed(h.db.pool, releasedAt + 10 * MIN, h.config.delayedAfterMs)).map((f) => f.orderNo)).toContain(held);
  });
});

describe('customer service: release and close', () => {
  it('release: HELD -> ACCEPTED with an outbox row (clock and priority from the release)', async () => {
    const { held } = await heldPair();
    expect(await count(h.db, 'outbox', 'order_no = $1', [held])).toBe(0);
    await h.advance(MIN);
    const res = await release(held);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ orderNo: held, state: 'ACCEPTED' });
    const { rows } = await h.db.pool.query(
      `SELECT o.released_at, x.priority_at, x.next_attempt_at FROM orders o JOIN outbox x USING (order_no) WHERE order_no = $1`,
      [held],
    );
    expect(rows[0].released_at.getTime()).toBe(h.clock.now());
    expect(rows[0].priority_at.getTime()).toBe(h.clock.now());
  });

  it('close: HELD -> CLOSED_DUPLICATE naming the original; never gets an outbox row', async () => {
    const { original, held } = await heldPair();
    const res = await close(held);
    expect(JSON.parse(res.body)).toMatchObject({ state: 'CLOSED_DUPLICATE', heldOf: original, statusText: `Closed as a repeat of order ${original}, which is being delivered` });
    expect(await count(h.db, 'outbox', 'order_no = $1', [held])).toBe(0);
  });

  it('only HELD orders can be decided: 409 otherwise, 404 for an unknown number', async () => {
    const { original, held } = await heldPair();
    expect((await release(original)).statusCode).toBe(409);
    await close(held);
    expect((await release(held)).statusCode).toBe(409);
    expect((await close('NK-2026-999999')).statusCode).toBe(404);
  });

  it('a release racing a close: exactly one wins, every time (20 races)', async () => {
    for (let i = 0; i < 20; i++) {
      const { held } = await heldPair();
      const [r, c] = await Promise.all([release(held), close(held)]);
      expect([r.statusCode, c.statusCode].sort()).toEqual([200, 409]);
      const { rows } = await h.db.pool.query(`SELECT state FROM orders WHERE order_no = $1`, [held]);
      expect(await count(h.db, 'outbox', 'order_no = $1', [held])).toBe(rows[0].state === 'RECEIVED' ? 1 : 0);
    }
  });
});

describe('ops: list and replay DELAYED', () => {
  it('lists DELAYED orders oldest first and makes them due now', async () => {
    const a = await h.post(rep('T-OPS-1', { retailerId: fresh() }));
    await h.advance(10 * MIN);
    await flagDelayed(h.db.pool, h.clock.now(), h.config.delayedAfterMs);
    // As the relay leaves it after a failed attempt: due again in a minute.
    await h.db.pool.query(`UPDATE outbox SET next_attempt_at = $2 WHERE order_no = $1`, [a.body.orderNo, new Date(h.clock.now() + MIN)]);
    const listed = await listDelayed(h.db.pool, h.clock.now());
    expect(listed.find((r) => r.orderNo === a.body.orderNo)).toMatchObject({ ageMinutes: 10, source: 'rep' });
    expect(await replayDelayed(h.db.pool, h.clock.now())).toBeGreaterThanOrEqual(1);
    const { rows } = await h.db.pool.query(`SELECT next_attempt_at FROM outbox WHERE order_no = $1`, [a.body.orderNo]);
    expect(rows[0].next_attempt_at.getTime()).toBe(h.clock.now());
  });
});
