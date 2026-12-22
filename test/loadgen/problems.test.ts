// Step 4: the load generator logs what a rep or retailer would see as a problem: an intake error,
// an order shown DELAYED (also after ACCEPTED: the regression case), or an order not finished 15
// minutes after its 202 (HELD and FULFILLED are not problems).
import { describe, expect, it } from 'vitest';
import { virtualAt } from '../../src/config/index.ts';
import { runChainBatch } from '../../tools/loadgen/clients/chain.ts';
import type { ProblemKind } from '../../tools/loadgen/clients/common.ts';
import { runPortal } from '../../tools/loadgen/clients/portal.ts';
import { runRep } from '../../tools/loadgen/clients/rep.ts';
import { harness, plannedOrder, speedOneFrom } from './helpers.ts';

const AT = virtualAt('2026-12-31', '16:30');

function withProblems(opts: Parameters<typeof harness>[0] = {}) {
  const h = harness({ schedule: speedOneFrom(AT), clients: { statusFollowMs: 40 * 60_000, repGiveUpMs: 5 * 60_000 }, ...opts });
  const problems: Array<{ kind: ProblemKind; at: number; detail: Record<string, unknown> }> = [];
  h.ctx.problem = (kind, detail) => problems.push({ kind, at: h.clock.now(), detail });
  return { h, problems };
}

describe('intake errors', () => {
  it('a 503 answer is an intake error the user saw', async () => {
    const { h, problems } = withProblems();
    h.transport.onOrder = (_r, _c, n) => (n === 1 ? { status: 503, body: { error: 'TEMPORARILY_UNAVAILABLE' } } : { status: 202, body: { orderNo: 'N-1', state: 'ACCEPTED' } });
    h.transport.onGet = (orderNo) => ({ status: 200, body: { orderNo, state: 'FULFILLED' } });
    await h.run((ctx) => runRep(ctx, plannedOrder({ ref: 'L-E1', source: 'rep', createdAt: AT })));
    expect(problems.map((p) => p.kind)).toEqual(['intake-error']);
    expect(problems[0]!.at).toBe(AT);
    expect(problems[0]!.detail).toMatchObject({ ref: 'L-E1', httpStatus: 503 });
  });

  it('no answer within the client timeout is an intake error', async () => {
    const { h, problems } = withProblems();
    h.transport.onOrder = () => 'hang';
    await h.run((ctx) => runPortal(ctx, plannedOrder({ ref: 'L-E2', source: 'portal', createdAt: AT })));
    expect(problems[0]).toMatchObject({ kind: 'intake-error', detail: { outcome: 'no-answer' } });
  });

  it('a chain batch answered 503 is an intake error', async () => {
    const { h, problems } = withProblems();
    h.transport.onBatch = (_r, n) => (n === 1 ? { status: 503, body: {} } : { status: 200, body: { results: [{ poNumber: 'PO-1', outcome: 'accepted', orderNo: 'N-C', state: 'ACCEPTED' }] } });
    h.transport.onGet = (orderNo) => ({ status: 200, body: { orderNo, state: 'FULFILLED' } });
    const o = plannedOrder({ ref: 'L-E3', source: 'chain', createdAt: AT, chainId: 'CH-1', clientKey: 'PO-1' });
    await h.run((ctx) => runChainBatch(ctx, { batchId: 'B-1', chainId: 'CH-1', sendAt: AT, refs: ['L-E3'] }, [o], new Map()));
    expect(problems.map((p) => p.kind)).toEqual(['intake-error']);
  });
});

describe('DELAYED seen', () => {
  it('ACCEPTED at the first look, DELAYED at a later one: noted when first seen DELAYED', async () => {
    const { h, problems } = withProblems();
    h.transport.onOrder = () => ({ status: 202, body: { orderNo: 'N-D', state: 'ACCEPTED' } });
    h.transport.onGet = (orderNo) => ({ status: 200, body: { orderNo, state: h.clock.now() - AT >= 10 * 60_000 ? 'DELAYED' : 'ACCEPTED' } });
    await h.run((ctx) => runRep(ctx, plannedOrder({ ref: 'L-D', source: 'rep', createdAt: AT })));
    const seen = problems.find((p) => p.kind === 'delayed-seen');
    expect(seen).toBeDefined();
    expect(seen!.at - AT).toBe(10 * 60_000); // polls every 5 min: the 10-min look is the first DELAYED
    expect(h.notes.some((n) => n.name === 'first-delayed-seen')).toBe(true);
  });
});

describe('unfulfilled 15 minutes after the 202', () => {
  it('an order still ACCEPTED at 15 min is a problem (the retailer phones)', async () => {
    const { h, problems } = withProblems();
    h.transport.onOrder = () => ({ status: 202, body: { orderNo: 'N-U', state: 'ACCEPTED' } });
    h.transport.onGet = (orderNo) => ({ status: 200, body: { orderNo, state: 'ACCEPTED' } });
    await h.run((ctx) => runPortal(ctx, plannedOrder({ ref: 'L-U', source: 'portal', createdAt: AT })));
    const p = problems.find((x) => x.kind === 'unfulfilled-15m');
    expect(p).toBeDefined();
    expect(p!.at - AT).toBe(15 * 60_000);
    expect(p!.detail).toMatchObject({ ref: 'L-U', orderNo: 'N-U', state: 'ACCEPTED' });
  });

  it.each(['HELD', 'FULFILLED', 'FAILED'])('%s at 15 min is not a problem', async (state) => {
    const { h, problems } = withProblems();
    h.transport.onOrder = () => ({ status: 202, body: { orderNo: 'N-H', state: 'ACCEPTED' } });
    h.transport.onGet = (orderNo) => ({ status: 200, body: { orderNo, state: h.clock.now() - AT >= 15 * 60_000 ? state : 'ACCEPTED' } });
    await h.run((ctx) => runRep(ctx, plannedOrder({ ref: `L-${state}`, source: 'rep', createdAt: AT })));
    expect(problems).toEqual([]);
  });

  it('a chain order is checked too, from the batch answer', async () => {
    const { h, problems } = withProblems();
    h.transport.onBatch = () => ({ status: 200, body: { results: [{ poNumber: 'PO-2', outcome: 'accepted', orderNo: 'N-CU', state: 'ACCEPTED' }] } });
    h.transport.onGet = (orderNo) => ({ status: 200, body: { orderNo, state: 'DELAYED' } });
    const o = plannedOrder({ ref: 'L-CU', source: 'chain', createdAt: AT, chainId: 'CH-1', clientKey: 'PO-2' });
    await h.run((ctx) => runChainBatch(ctx, { batchId: 'B-2', chainId: 'CH-1', sendAt: AT, refs: ['L-CU'] }, [o], new Map()));
    expect(problems).toEqual([expect.objectContaining({ kind: 'unfulfilled-15m', detail: expect.objectContaining({ orderNo: 'N-CU', state: 'DELAYED' }) })]);
  });
});
