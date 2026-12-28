// The relay against the simulator: every warehouse answer, the same order number on every
// attempt, timeouts at recorded share 0 and 1, late records, and HELD orders never claimed.
import { afterEach, describe, expect, it } from 'vitest';
import type { Fault } from '../../sim/warehouse/behaviour.ts';
import { lookup } from '../../tools/ops/commands.ts';
import { priceMismatchLines, startRelayHarness, type RelayHarness } from './helpers.ts';

let h: RelayHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function fulfilled(hh: RelayHarness, orderNo: string) {
  await hh.waitFor(`${orderNo} FULFILLED`, async () => (await hh.state(orderNo)).state === 'FULFILLED');
}

async function outboxRow(hh: RelayHarness, orderNo: string) {
  const { rows } = await hh.db.pool.query(`SELECT attempts, done_at, last_outcome, lease_until FROM outbox WHERE order_no = $1`, [orderNo]);
  return rows[0];
}

describe('relay: warehouse answers', () => {
  it('201 -> FULFILLED with one warehouse record; the outbox row is finished, not deleted', async () => {
    h = await startRelayHarness();
    const { orderNo } = await h.order('R-W1');
    await h.startRelay({ concurrency: 1 });
    await fulfilled(h, orderNo);
    expect(h.records(orderNo)).toBe(1);
    expect(await outboxRow(h, orderNo)).toMatchObject({ attempts: 1, last_outcome: '201', lease_until: null, done_at: expect.any(Date) });
    expect(h.logs.find((l) => l.msg === 'order fulfilled')?.obj).toMatchObject({ orderNo, clientRef: 'ref-R-W1' });
  });

  it('422 -> FAILED with the warehouse reason code and text, sent exactly once', async () => {
    h = await startRelayHarness();
    const { orderNo } = await h.order('R-W2', { lines: priceMismatchLines(h.sim) });
    await h.startRelay({ concurrency: 1 });
    await h.waitFor('FAILED', async () => (await h!.state(orderNo)).state === 'FAILED');
    const { rows } = await h.db.pool.query(`SELECT failure_code, failure_text FROM orders WHERE order_no = $1`, [orderNo]);
    expect(rows[0].failure_code).toBe('PRICE_MISMATCH');
    expect(rows[0].failure_text).toMatch(/does not match the price list/);
    await new Promise((r) => setTimeout(r, 300)); // well past any retry delay at speed 100
    expect(h.attempts(orderNo)).toBe(1);
    expect(h.records(orderNo)).toBe(0);
  });

  it('503 -> retried with the same order number, then FULFILLED', async () => {
    let first = true;
    h = await startRelayHarness({ faultOverride: (_no, attempt) => (attempt === 1 && first ? ((first = false), { kind: 'unavailable' }) : undefined) });
    const { orderNo } = await h.order('R-W3');
    await h.startRelay({ concurrency: 1 });
    await fulfilled(h, orderNo);
    expect(h.attempts(orderNo)).toBe(2);
    expect(h.records(orderNo)).toBe(1);
    expect(h.calls.map((c) => c.orderNo)).toEqual([orderNo, orderNo]);
  });
});

describe.each([0, 1])('relay: timeouts at WAREHOUSE_TIMEOUT_RECORDED_SHARE=%i', (share) => {
  it('every first attempt hangs past our 20 s timeout; every order still ends FULFILLED with exactly one record', async () => {
    // share 1: the hung call recorded the order (8 s in), so our retry gets 409.
    // share 0: it never records, so our retry records it (201).
    const fault = (_no: string, attempt: number): Fault | undefined => (attempt === 1 ? { kind: 'hang', recordAfterMs: share === 1 ? 8_000 : null } : undefined);
    h = await startRelayHarness({ faultOverride: fault });
    const orders = await Promise.all(Array.from({ length: 12 }, (_, i) => h!.order(`R-T${share}-${i}`)));
    await h.startRelay();
    for (const o of orders) await fulfilled(h, o.orderNo);
    for (const o of orders) {
      expect(h.records(o.orderNo)).toBe(1);
      expect(h.attempts(o.orderNo)).toBe(2);
    }
    const second = h.calls.filter((c) => c.result.kind === 'success').map((c) => (c.result as { status: number }).status);
    expect(new Set(second)).toEqual(new Set([share === 1 ? 409 : 201]));
  });
});

describe('relay: late records', () => {
  it('a hung call that records after our retry already recorded leaves exactly one record', async () => {
    // Attempt 1 hangs and records 40 s in; our timeout fires at 20 s and the retry records at ~29-33 s.
    h = await startRelayHarness({ faultOverride: (_no, attempt) => (attempt === 1 ? { kind: 'hang', recordAfterMs: 40_000 } : undefined) });
    const { orderNo } = await h.order('R-W4');
    await h.startRelay({ concurrency: 1 });
    await fulfilled(h, orderNo);
    await h.waitFor('late record no-op', async () => (h!.sim.state.get(orderNo)?.lateRecordNoops ?? 0) === 1);
    expect(h.records(orderNo)).toBe(1);
    expect(h.sim.state.get(orderNo)?.recordedByAttempt).toBe(2);
  });
});

describe('relay: HELD orders', () => {
  it('are never claimed or sent; the original goes through', async () => {
    h = await startRelayHarness();
    const original = await h.order('R-H1', { source: 'rep', tabletOrderId: 'T-1' });
    const held = await h.order('R-H1', { source: 'rep', tabletOrderId: 'T-2' }); // identical, new key, within 10 min
    expect(held.state).toBe('HELD');
    await h.startRelay();
    await fulfilled(h, original.orderNo);
    await new Promise((r) => setTimeout(r, 300));
    expect((await h.state(held.orderNo)).state).toBe('HELD');
    expect(h.attempts(held.orderNo)).toBe(0);
    expect(h.calls.some((c) => c.orderNo === held.orderNo)).toBe(false);

    // Customer service releases it (a genuine top-up): now it is sent, and recorded once.
    const res = await h.intake.inject({ method: 'POST', url: `/cs/orders/${held.orderNo}/release` });
    expect(res.statusCode).toBe(200);
    await fulfilled(h, held.orderNo);
    expect(h.records(held.orderNo)).toBe(1);
  });
});

describe('ops lookup', () => {
  it('answers from the warehouse within the timeout: 200 when recorded, 404 otherwise', async () => {
    h = await startRelayHarness();
    const { orderNo } = await h.order('R-LK');
    await h.startRelay({ concurrency: 1 });
    await fulfilled(h, orderNo);
    const found = await lookup(h.sim.url, orderNo, h.sim.clock, h.config.relay.lookupTimeoutMs);
    expect(found).toMatchObject({ status: 200, body: { orderNo, recorded: true } });
    expect((await lookup(h.sim.url, 'NK-2026-999999', h.sim.clock, h.config.relay.lookupTimeoutMs)).status).toBe(404);
    h.sim.warehouse.outage.start();
    expect((await lookup(h.sim.url, orderNo, h.sim.clock, h.config.relay.lookupTimeoutMs)).status).toBe('timeout');
  });
});

describe('relay: LISTEN connection', () => {
  it('is restored after Postgres drops it (restart), and orders still go through', async () => {
    h = await startRelayHarness();
    await h.startRelay({ concurrency: 1 });
    const listeners = async () =>
      (await h!.db.pool.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query = 'LISTEN outbox_due'`)).rows.map((r) => r.pid);
    await h.waitFor('LISTEN connection', async () => (await listeners()).length === 1);
    const [before] = await listeners();
    await h.db.pool.query(`SELECT pg_terminate_backend($1)`, [before]);
    await h.waitFor('LISTEN restored', async () => h!.logs.some((l) => l.msg === 'LISTEN connection restored'));
    expect(h.logs.some((l) => l.level === 'warn' && /LISTEN connection failed/.test(l.msg))).toBe(true);
    const after = await listeners();
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before);
    const { orderNo } = await h.order('R-L1');
    await fulfilled(h, orderNo);
    expect(h.records(orderNo)).toBe(1);
  });
});
