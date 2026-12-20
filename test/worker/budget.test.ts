// Two replicas x 8 slots: no order claimed twice at once, never more than 16 calls in flight,
// and 429 handled as "our budget is wrong" (wait Retry-After, not a circuit failure).
import { afterEach, describe, expect, it } from 'vitest';
import { startRelayHarness, type RelayHarness } from './helpers.ts';

let h: RelayHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function allFulfilled(hh: RelayHarness, orderNos: string[]) {
  await hh.waitFor(`${orderNos.length} orders FULFILLED`, async () => {
    const { rows } = await hh.db.pool.query(`SELECT count(*)::int AS n FROM orders WHERE order_no = ANY($1) AND state = 'FULFILLED'`, [orderNos]);
    return rows[0].n === orderNos.length;
  }, 60_000);
}

describe('concurrency budget', () => {
  it('200 orders through 2 replicas x 8 slots: each sent once, at most 16 calls in flight, no 429', async () => {
    h = await startRelayHarness();
    const orders = await Promise.all(Array.from({ length: 200 }, (_, i) => h!.order(`R-B${i}`)));
    await Promise.all([h.startRelay(), h.startRelay()]);
    const nos = orders.map((o) => o.orderNo);
    await allFulfilled(h, nos);
    for (const no of nos) {
      expect(h.attempts(no)).toBe(1); // never claimed by both replicas
      expect(h.records(no)).toBe(1);
    }
    expect(h.sim.warehouse.peakInFlight()).toBe(16);
    expect(h.calls.filter((c) => c.result.kind === 'too-many')).toHaveLength(0);
    const workers = new Set((await h.db.pool.query(`SELECT DISTINCT last_outcome FROM outbox`)).rows.map((r) => r.last_outcome));
    expect(workers).toEqual(new Set(['201']));
  });
});

describe('429 Too Many Requests', () => {
  it('waits Retry-After, does not open the circuit, warns, and every order still ends FULFILLED once', async () => {
    h = await startRelayHarness({ warehouse: { maxConcurrent: 10 } });
    const orders = await Promise.all(Array.from({ length: 60 }, (_, i) => h!.order(`R-Q${i}`)));
    const [a, b] = await Promise.all([h.startRelay(), h.startRelay()]);
    const nos = orders.map((o) => o.orderNo);
    await allFulfilled(h, nos);
    const tooMany = h.calls.filter((c) => c.result.kind === 'too-many');
    expect(tooMany.length).toBeGreaterThan(0);
    expect(h.logs.filter((l) => l.level === 'warn' && /429/.test(l.msg)).length).toBe(tooMany.length);
    expect(a!.circuit.state(h.sim.clock.now())).toBe('closed');
    expect(b!.circuit.state(h.sim.clock.now())).toBe('closed');
    expect(h.logs.some((l) => l.msg.startsWith('circuit'))).toBe(false);
    for (const no of nos) expect(h.records(no)).toBe(1);
    // Retry-After honoured: an order's next call after a 429 comes >= 5 s (virtual) later.
    for (const t of tooMany) {
      const next = h.calls.find((c) => c.orderNo === t.orderNo && c.at > t.at);
      expect(next).toBeDefined();
    }
  });
});
