// Relay metrics against the in-process simulator: every answer class, in-flight back to 0 and
// within the budget, finished counters, 429s; and the cardinality check over both /metrics.
import { afterEach, describe, expect, it } from 'vitest';
import type { Fault } from '../../sim/warehouse/behaviour.ts';
import { priceMismatchLines, startRelayHarness, type RelayHarness } from '../worker/helpers.ts';
import { value, type Sample } from './parse.ts';

let h: RelayHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const answers = (m: Sample[], cls: string) => value(m, 'nk_warehouse_answers_total', { class: cls });
const sum = (ms: Sample[][], name: string, labels: Record<string, string> = {}) => ms.reduce((a, m) => a + value(m, name, labels), 0);

async function settled(hh: RelayHarness, n: number) {
  await hh.waitFor(`${n} orders finished`, async () => {
    const { rows } = await hh.db.pool.query(`SELECT count(*)::int AS n FROM orders WHERE state IN ('FULFILLED', 'FAILED')`);
    return rows[0].n === n;
  }, 60_000);
}

describe('warehouse answers by class', () => {
  it('counts 2xx, 409, 422, 503 and timeout, times each call in virtual seconds, and returns in-flight to 0', async () => {
    const faults = new Map<string, (attempt: number) => Fault | undefined>();
    h = await startRelayHarness({ faultOverride: (no, attempt) => faults.get(no)?.(attempt) });
    const ok = await h.order('R-AC1');
    const rejected = await h.order('R-AC2', { lines: priceMismatchLines(h.sim) });
    const quick503 = await h.order('R-AC3');
    const hung = await h.order('R-AC4');
    faults.set(quick503.orderNo, (a) => (a === 1 ? { kind: 'unavailable' } : undefined));
    faults.set(hung.orderNo, (a) => (a === 1 ? { kind: 'hang', recordAfterMs: 8_000 } : undefined)); // retry gets 409
    await h.startRelay({ concurrency: 2 });
    await settled(h, 4);
    expect((await h.state(ok.orderNo)).state).toBe('FULFILLED');

    const m = await h.relayMetrics(0);
    expect(answers(m, '2xx')).toBe(2); // ok, and the 503 order's retry
    expect(answers(m, '409')).toBe(1);
    expect(answers(m, '422')).toBe(1);
    expect(answers(m, '503')).toBe(1);
    expect(answers(m, 'timeout')).toBe(1);
    expect(answers(m, '429')).toBe(0);
    expect(value(m, 'nk_warehouse_in_flight')).toBe(0);
    expect(value(m, 'nk_warehouse_budget')).toBe(2);
    expect(value(m, 'nk_orders_finished_total', { state: 'FULFILLED' })).toBe(3);
    expect(value(m, 'nk_orders_finished_total', { state: 'FAILED' })).toBe(1);
    // Virtual seconds: the simulated 8 s call, and the 20 s timeout.
    expect(value(m, 'nk_warehouse_call_duration_seconds_count', { class: '2xx' })).toBe(2);
    expect(value(m, 'nk_warehouse_call_duration_seconds_bucket', { class: '2xx', le: '6' })).toBe(0);
    expect(value(m, 'nk_warehouse_call_duration_seconds_bucket', { class: '2xx', le: '15' })).toBe(2); // 8 s plus timer lag at speed 100
    expect(value(m, 'nk_warehouse_call_duration_seconds_bucket', { class: 'timeout', le: '15' })).toBe(0);
    expect(value(m, 'nk_warehouse_call_duration_seconds_bucket', { class: 'timeout', le: '30' })).toBe(1);
    expect(value(m, 'nk_circuit_state')).toBe(0);
  });

  it('counts 429s', async () => {
    h = await startRelayHarness({ warehouse: { maxConcurrent: 10 } });
    await Promise.all(Array.from({ length: 40 }, (_, i) => h!.order(`R-AQ${i}`)));
    await Promise.all([h.startRelay(), h.startRelay()]);
    await settled(h, 40);
    const ms = [await h.relayMetrics(0), await h.relayMetrics(1)];
    const tooMany = h.calls.filter((c) => c.result.kind === 'too-many').length;
    expect(tooMany).toBeGreaterThan(0);
    expect(sum(ms, 'nk_warehouse_answers_total', { class: '429' })).toBe(tooMany);
    expect(sum(ms, 'nk_warehouse_in_flight')).toBe(0);
  });
});

describe('budget and cardinality', () => {
  it('200 orders on 2 replicas: in-flight summed over replicas never above 16; no per-order label values; bounded series', async () => {
    h = await startRelayHarness();
    const orders = await Promise.all(Array.from({ length: 200 }, (_, i) => h!.order(`R-CARD${i}`, { source: 'rep', tabletOrderId: `T-CARD-${i}` })));
    await Promise.all([h.startRelay(), h.startRelay()]);
    let peak = 0;
    let done = false;
    const sampler = (async () => {
      while (!done) {
        const total = sum([await h!.relayMetrics(0), await h!.relayMetrics(1)], 'nk_warehouse_in_flight');
        peak = Math.max(peak, total);
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    await settled(h, 200);
    done = true;
    await sampler;
    expect(peak).toBeGreaterThan(8);
    expect(peak).toBeLessThanOrEqual(16);

    const all = [await h.intakeMetrics(), await h.relayMetrics(0), await h.relayMetrics(1)];
    const ids = [...orders.map((o) => o.orderNo), ...orders.map((_, i) => `T-CARD-${i}`), ...orders.map((_, i) => `ref-R-CARD${i}`)];
    const labelValues = new Set(all.flat().flatMap((s) => Object.values(s.labels)));
    expect(ids.filter((id) => labelValues.has(id))).toEqual([]);
    expect([...labelValues].filter((v) => /NK-\d{4}-\d+|T-CARD|R-CARD/.test(v))).toEqual([]);
    // Series do not grow with orders: fixed bounds per process (no process metrics in tests).
    expect(all[0]!.length).toBeLessThan(150);
    expect(all[1]!.length).toBeLessThan(80);
  });
});
