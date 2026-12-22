// Leases: a worker that dies mid-call is replaced after LEASE_MS, with no duplicate (recorded
// share 0 and 1). Circuit breaker: an outage opens it, only probes go out, and when the
// warehouse answers again DELAYED orders are sent at once, each recorded once.
import { value } from '../metrics/parse.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { startDelayedSweep } from '../../src/worker/delayed.ts';
import { claimNext, recordRetry } from '../../src/worker/store.ts';
import { sendOrder } from '../../src/worker/warehouse-client.ts';
import { startRelayHarness, type RelayHarness } from './helpers.ts';

let h: RelayHarness | undefined;
let stopSweep: (() => void) | undefined;
afterEach(async () => {
  stopSweep?.();
  stopSweep = undefined;
  await h?.close();
  h = undefined;
});

describe.each([0, 1])('lease expiry, recorded share %i', (share) => {
  it('a worker that died mid-call is replaced after LEASE_MS; exactly one warehouse record', async () => {
    h = await startRelayHarness();
    const { orderNo } = await h.order(`R-L${share}`);
    const leaseMs = h.config.relay.leaseMs;
    // The "dead" worker claims the order; with share 1 its call reached the warehouse and recorded.
    const claimedAt = h.sim.clock.now();
    const dead = await claimNext(h.db.pool, claimedAt, 'dead-worker', leaseMs);
    expect(dead?.orderNo).toBe(orderNo);
    if (share === 1) {
      const r = await sendOrder(h.sim.url, { orderNo, retailerId: dead!.retailerId, lines: dead!.lines }, h.sim.clock, 20_000);
      expect(r).toEqual({ kind: 'success', status: 201 });
    }
    await h.startRelay();
    await h.waitFor('FULFILLED', async () => (await h!.state(orderNo)).state === 'FULFILLED');
    const relayCall = h.calls.find((c) => c.orderNo === orderNo)!;
    expect(relayCall.at).toBeGreaterThanOrEqual(claimedAt + leaseMs); // not before the lease expired
    expect(relayCall.result).toEqual({ kind: 'success', status: share === 1 ? 409 : 201 });
    expect(h.records(orderNo)).toBe(1);
    // The dead worker comes back late: it no longer owns the lease, so it cannot reschedule.
    expect(await recordRetry(h.db.pool, orderNo, 'dead-worker', h.sim.clock.now(), 1000, 'timeout')).toBe(false);
    expect((await h.state(orderNo)).state).toBe('FULFILLED');
  });
});

describe('circuit breaker in the relay', () => {
  it('opens in an outage, sends only probes, and on recovery sends DELAYED orders at once, each recorded once', async () => {
    h = await startRelayHarness();
    h.sim.warehouse.outage.start();
    const orders = await Promise.all(Array.from({ length: 30 }, (_, i) => h!.order(`R-O${i}`)));
    const relay = await h.startRelay();
    stopSweep = startDelayedSweep(h.db.pool, h.sim.clock, h.config.relay.delayedSweepIntervalMs, h.config.delayedAfterMs, { warn: () => {}, error: () => {} });

    await h.waitFor('circuit open', async () => h!.logs.some((l) => l.msg === 'circuit open'));
    const openedAt = h.sim.clock.now();
    expect(value(await h.relayMetrics(0), 'nk_circuit_state')).toBe(2);
    // Hung calls from before the circuit opened end at our 20 s timeout; after that only probes.
    await h.waitFor('first wave over', async () => h!.sim.clock.now() > openedAt + 25_000);
    let maxInFlight = 0;
    await h.waitFor('orders DELAYED', async () => {
      maxInFlight = Math.max(maxInFlight, h!.sim.warehouse.inFlight());
      const { rows } = await h!.db.pool.query(`SELECT count(*)::int AS n FROM orders WHERE delayed_at IS NOT NULL`);
      return rows[0].n === orders.length;
    }, 30_000);
    expect(maxInFlight).toBeLessThanOrEqual(1);
    for (const o of orders) expect(h.records(o.orderNo)).toBe(0);
    const { rows: states } = await h.db.pool.query(`SELECT DISTINCT state FROM orders`);
    expect(states.map((r) => r.state).every((s) => ['RECEIVED', 'SUBMITTING', 'RETRY_WAIT'].includes(s))).toBe(true);

    h.sim.warehouse.outage.stop();
    const stoppedAt = h.sim.clock.now();
    await h.waitFor('all FULFILLED', async () => {
      const { rows } = await h!.db.pool.query(`SELECT count(*)::int AS n FROM orders WHERE state = 'FULFILLED'`);
      return rows[0].n === orders.length;
    }, 30_000);
    const doneAt = h.sim.clock.now();
    for (const o of orders) expect(h.records(o.orderNo)).toBe(1);
    expect(h.logs.some((l) => l.msg === 'circuit closed')).toBe(true);
    // On close, DELAYED orders not yet due are made due (here they all were already: nothing is
    // claimed while open). The store-level effect is tested in ops.test.ts.
    expect(h.logs.some((l) => l.msg.startsWith('circuit closed: DELAYED'))).toBe(true);
    // Sent at once, not at the next slow retry: 30 orders x 8 s over 8 slots ~ 30 s, plus the
    // probe wait (<= 30 s open period + one 20 s hung probe).
    expect(doneAt - stoppedAt).toBeLessThan(120_000);
    expect(relay.circuit.state(doneAt)).toBe('closed');
    // The circuit gauge went closed -> open -> half-open -> closed, and is back at 0.
    const m = await h.relayMetrics(0);
    expect(value(m, 'nk_circuit_state')).toBe(0);
    for (const to of ['open', 'half-open', 'closed']) expect(value(m, 'nk_circuit_transitions_total', { to })).toBeGreaterThanOrEqual(1);
    expect(value(m, 'nk_warehouse_answers_total', { class: 'timeout' })).toBeGreaterThanOrEqual(5);
  });
});
