// Done-check (Step 1, clock part, through the real load-generator clients): the 1-minute rep
// retry, the 2-minute chain resend and a 3-day tablet replay give the same virtual outcomes at
// speed 1 and at the certification schedule's speeds. Plus the client behaviours the run needs.
import { describe, expect, it } from 'vitest';
import { virtualAt } from '../../src/config/index.ts';
import { runChainBatch } from '../../tools/loadgen/clients/chain.ts';
import { runPortal } from '../../tools/loadgen/clients/portal.ts';
import { runRep } from '../../tools/loadgen/clients/rep.ts';
import type { LedgerOrder } from '../../tools/loadgen/ledger.ts';
import type { PlannedBatch, PlannedOrder } from '../../tools/loadgen/plan.ts';
import type { SingleOrderRequest } from '../../tools/loadgen/transport.ts';
import { attempts, harness, plannedOrder, speedOneFrom } from './helpers.ts';

// Start points inside the certification schedule: compressed day (60), a 60 -> 600 change,
// a 60 -> 1 change into the real-time window, and 1 -> 60 at its end.
const START_POINTS: Array<[string, number]> = [
  ['day 1 10:00 (speed 60)', virtualAt('2026-12-30', '10:00')],
  ['day 1 18:55 (60 -> 600)', virtualAt('2026-12-30', '18:55')],
  ['day 2 15:55 (60 -> 1)', virtualAt('2026-12-31', '15:55')],
  ['day 2 17:25 (1 -> 60)', virtualAt('2026-12-31', '17:25')],
];

/** Offsets (virtual ms from `start`) and kinds of every attempt the client made. */
async function repRetryOffsets(scheduleStart: number | null, at: number): Promise<string[]> {
  const h = harness({ ...(scheduleStart === null ? {} : { schedule: speedOneFrom(scheduleStart) }), clients: { repGiveUpMs: 10 * 60_000 } });
  h.transport.onOrder = () => 'hang';
  await h.run((ctx) => runRep(ctx, plannedOrder({ ref: 'L-1', source: 'rep', createdAt: at })));
  expect(h.notes.map((n) => n.name)).toEqual(['rep-gave-up']);
  return attempts(h.ledger.entries).map((a) => `${(a.sentAtVirtual - at) / 1000}s:${a.kind}`);
}

const REP_EXPECTED = ['0s:send', '15s:retry', '75s:retry', '135s:retry', '195s:retry', '255s:retry', '315s:retry', '375s:retry', '435s:retry', '495s:retry', '555s:retry'];

describe('rep app: waits 15 s, then retries every minute (same key)', () => {
  it('at speed 1', async () => {
    const at = virtualAt('2026-12-30', '10:00');
    expect(await repRetryOffsets(at, at)).toEqual(REP_EXPECTED);
  });

  it.each(START_POINTS)('in the certification schedule from %s', async (_l, at) => {
    expect(await repRetryOffsets(null, at)).toEqual(REP_EXPECTED);
  });

  it('keeps the same tablet order ID on every retry', async () => {
    const h = harness({ clients: { repGiveUpMs: 5 * 60_000 } });
    h.transport.onOrder = () => 'hang';
    await h.run((ctx) => runRep(ctx, plannedOrder({ ref: 'L-1', source: 'rep', createdAt: virtualAt('2026-12-30', '10:00') })));
    const keys = new Set(h.transport.calls.map((c) => (c.req as SingleOrderRequest).tabletOrderId));
    expect([...keys]).toEqual(['T-L-1']);
  });

  it('treats a 503 like no answer (A6) and stops at the first real answer', async () => {
    const h = harness({});
    h.transport.onOrder = (_r, _c, n) => (n < 3 ? { status: 503, body: { error: 'TEMPORARILY_UNAVAILABLE' } } : { status: 202, body: { orderNo: 'N-7', state: 'ACCEPTED' } });
    const at = virtualAt('2026-12-30', '10:00');
    await h.run((ctx) => runRep(ctx, plannedOrder({ ref: 'L-1', source: 'rep', createdAt: at })));
    expect(attempts(h.ledger.entries).map((a) => [(a.sentAtVirtual - at) / 1000, a.answer.outcome])).toEqual([
      [0, 'unavailable'],
      [15, 'unavailable'],
      [75, 'accepted'],
    ]);
  });
});

async function chainOffsets(scheduleStart: number | null, at: number): Promise<string[]> {
  const h = harness(scheduleStart === null ? {} : { schedule: speedOneFrom(scheduleStart) });
  h.transport.onBatch = () => ({ status: 503, body: { error: 'TEMPORARILY_UNAVAILABLE' } });
  const o = plannedOrder({ ref: 'L-C', source: 'chain', createdAt: at, chainId: 'CH-1', clientKey: 'CH-1-PO-1' });
  const batch: PlannedBatch = { batchId: 'B-1', chainId: 'CH-1', sendAt: at, refs: ['L-C'] };
  await h.run((ctx) => runChainBatch(ctx, batch, [o], new Map()));
  expect(h.notes.map((n) => n.name)).toEqual(['chain-gave-up']);
  return attempts(h.ledger.entries).map((a) => `${(a.sentAtVirtual - at) / 60_000}min:${a.kind}`);
}

const CHAIN_EXPECTED = ['0min:send', '2min:resend', '4min:resend', '6min:resend', '960min:manual-resend', '1020min:manual-resend', '1080min:manual-resend'];

describe('chain integration: resends the same batch 3 times, 2 minutes apart, then manually (A9)', () => {
  it('at speed 1', async () => {
    const at = virtualAt('2026-12-30', '10:00');
    expect(await chainOffsets(at, at)).toEqual(CHAIN_EXPECTED);
  });

  it.each(START_POINTS)('in the certification schedule from %s', async (_l, at) => {
    expect(await chainOffsets(null, at)).toEqual(CHAIN_EXPECTED);
  });

  it('resends the identical batch, including orders already accepted', async () => {
    const h = harness({});
    h.transport.onBatch = (req, n) => (n === 1 ? 'hang' : { status: 200, body: { results: req.orders.map((o, i) => ({ poNumber: o.poNumber, outcome: 'accepted', orderNo: `N-${i}` })) } });
    const at = virtualAt('2026-12-30', '10:00');
    const orders = [1, 2].map((i) => plannedOrder({ ref: `L-${i}`, source: 'chain', createdAt: at, chainId: 'CH-1', clientKey: `CH-1-PO-${i}` }));
    await h.run((ctx) => runChainBatch(ctx, { batchId: 'B-1', chainId: 'CH-1', sendAt: at, refs: ['L-1', 'L-2'] }, orders, new Map()));
    const [first, second] = h.transport.calls.map((c) => JSON.stringify(c.req));
    expect(second).toBe(first);
    expect(attempts(h.ledger.entries).map((a) => [a.ref, a.kind, a.answer.outcome])).toEqual([
      ['L-1', 'send', 'no-answer'],
      ['L-2', 'send', 'no-answer'],
      ['L-1', 'resend', 'accepted'],
      ['L-2', 'resend', 'accepted'],
    ]);
  });

  it('corrects a rejected order and sends it with a new PO number after the correction delay', async () => {
    const h = harness({});
    const at = virtualAt('2026-12-30', '10:00');
    const bad = plannedOrder({ ref: 'L-1', source: 'chain', createdAt: at, chainId: 'CH-1', clientKey: 'CH-1-PO-1', expected: 'intake-reject', correctionRef: 'L-2' });
    const fixed = plannedOrder({ ref: 'L-2', source: 'chain', createdAt: 0, chainId: 'CH-1', clientKey: 'CH-1-PO-2', intent: 'corrected', relatedRef: 'L-1' });
    h.transport.onBatch = (req) => ({
      status: 200,
      body: { results: req.orders.map((o) => (o.poNumber === 'CH-1-PO-1' ? { poNumber: o.poNumber, outcome: 'rejected', reasons: ['line 1: quantity must be a positive integer'] } : { poNumber: o.poNumber, outcome: 'accepted', orderNo: 'N-9' })) },
    });
    await h.run((ctx) => runChainBatch(ctx, { batchId: 'B-1', chainId: 'CH-1', sendAt: at, refs: ['L-1'] }, [bad], new Map([['L-2', fixed]])));
    const batches = h.transport.calls.filter((c) => c.kind === 'batch');
    expect(batches.map((c) => [(c.at - at) / 60_000, (c.req as { orders: Array<{ poNumber: string }> }).orders[0]!.poNumber])).toEqual([
      [0, 'CH-1-PO-1'],
      [30, 'CH-1-PO-2'],
    ]);
    const corrected = h.ledger.entries.find((e): e is LedgerOrder => e.type === 'order' && e.ref === 'L-2')!;
    expect([corrected.intent, corrected.relatedRef]).toEqual(['corrected', 'L-1']);
  });
});

async function replayOffsets(scheduleStart: number | null, at: number): Promise<string[]> {
  const h = harness(scheduleStart === null ? {} : { schedule: speedOneFrom(scheduleStart) });
  const threeDays = 3 * 86_400_000;
  await h.run((ctx) => runRep(ctx, plannedOrder({ ref: 'L-1', source: 'rep', createdAt: at, sendAt: at + threeDays, offline: true })));
  const call = h.transport.calls[0]!;
  expect((call.req as SingleOrderRequest).clientCreatedAt).toBe(new Date(at).toISOString());
  return attempts(h.ledger.entries).map((a) => `${(a.sentAtVirtual - at) / 3_600_000}h:${a.kind}`);
}

describe('tablet replay 3 days after creation (rep time kept as clientCreatedAt)', () => {
  it('at speed 1', async () => {
    const at = virtualAt('2026-12-31', '17:20');
    expect(await replayOffsets(at, at)).toEqual(['72h:replay']);
  });

  it.each(START_POINTS)('in the certification schedule from %s', async (_l, at) => {
    expect(await replayOffsets(null, at)).toEqual(['72h:replay']);
  });

  it('a lost answer is replayed later with the same key and gets the stored outcome', async () => {
    const h = harness({});
    const at = virtualAt('2026-12-30', '10:00');
    const replayAt = at + 26 * 3_600_000;
    await h.run((ctx) => runRep(ctx, plannedOrder({ ref: 'L-1', source: 'rep', createdAt: at, lostResponseReplayAt: replayAt })));
    expect(attempts(h.ledger.entries).map((a) => [(a.sentAtVirtual - at) / 3_600_000, a.kind, a.answer.orderNo, !!a.droppedByClient])).toEqual([
      [0, 'send', 'N-1', true],
      [26, 'replay', 'N-1', false],
    ]);
    expect(new Set(h.transport.calls.filter((c) => c.kind === 'order').map((c) => (c.req as SingleOrderRequest).tabletOrderId))).toEqual(new Set(['T-L-1']));
  });
});

describe('portal: no key; clicks again while the page hangs (A8)', () => {
  it('re-clicks after a hang, all within 10 minutes, with the same client ref', async () => {
    const h = harness({});
    h.transport.onOrder = (_r, _c, n) => (n <= 2 ? 'hang' : { status: 202, body: { orderNo: 'N-5', state: 'ACCEPTED' } });
    const at = virtualAt('2026-12-30', '10:00');
    await h.run((ctx) => runPortal(ctx, plannedOrder({ ref: 'L-P', source: 'portal', createdAt: at })));
    const calls = h.transport.calls.filter((c) => c.kind === 'order');
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.clientRef === 'L-P' && (c.req as SingleOrderRequest).tabletOrderId === undefined)).toBe(true);
    expect(calls.at(-1)!.at - at).toBeLessThan(10 * 60_000);
    expect(attempts(h.ledger.entries).map((a) => a.kind)).toEqual(['send', 'reclick', 'reclick']);
  });

  it('a double click sends the same order twice within seconds', async () => {
    const h = harness({});
    const at = virtualAt('2026-12-30', '10:00');
    await h.run((ctx) => runPortal(ctx, plannedOrder({ ref: 'L-P', source: 'portal', createdAt: at, doubleClick: true })));
    const calls = h.transport.calls.filter((c) => c.kind === 'order');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.at - calls[0]!.at).toBeLessThanOrEqual(2_000);
  });
});

describe('re-entry after seeing DELAYED', () => {
  it.each(['rep', 'portal'] as const)('%s: re-enters identical contents as a new logical order', async (source) => {
    const h = harness({ load: { reentryRate: 1 }, clients: { statusFollowMs: 30 * 60_000 } });
    const at = virtualAt('2026-12-31', '16:41');
    h.transport.onOrder = (_r, clientRef) => ({ status: 202, body: { orderNo: clientRef.endsWith('-R') ? 'N-2' : 'N-1', state: 'ACCEPTED' } });
    h.transport.onGet = (orderNo) => ({ status: 200, body: { orderNo, state: orderNo === 'N-1' ? 'DELAYED' : 'HELD' } });
    const original: PlannedOrder = plannedOrder({ ref: 'L-9', source, createdAt: at });
    await h.run((ctx) => (source === 'rep' ? runRep(ctx, original) : runPortal(ctx, original)));

    const reentry = h.ledger.entries.find((e): e is LedgerOrder => e.type === 'order' && e.ref === 'L-9-R')!;
    expect(reentry).toMatchObject({ intent: 're-entry', expected: 'close-duplicate', relatedRef: 'L-9', retailerId: original.retailerId });
    const orderCalls = h.transport.calls.filter((c) => c.kind === 'order');
    expect(orderCalls).toHaveLength(2); // original + re-entry; the re-entry itself does not re-enter
    expect(orderCalls[1]!.at - at).toBeGreaterThanOrEqual(5 * 60_000); // after the first DELAYED was seen
    expect((orderCalls[1]!.req as SingleOrderRequest).lines).toEqual(original.lines);
    if (source === 'rep') expect((orderCalls[1]!.req as SingleOrderRequest).tabletOrderId).toBe('T-L-9-R');
  });
});
