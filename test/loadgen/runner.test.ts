// The whole load generator over a small plan, in the certification schedule, against a stub
// intake: every planned order is written to the ledger, sent, and answered as expected.
import { describe, expect, it } from 'vitest';
import { Catalogue } from '../../sim/warehouse/catalogue.ts';
import type { LedgerAttempt, LedgerOrder } from '../../tools/loadgen/ledger.ts';
import { buildPlan } from '../../tools/loadgen/plan.ts';
import { runPlan } from '../../tools/loadgen/runner.ts';
import type { BatchOrder, SingleOrderRequest } from '../../tools/loadgen/transport.ts';
import { config, harness } from './helpers.ts';

function structurallyValid(lines: BatchOrder['lines']): boolean {
  return lines.length > 0 && lines.every((l) => l.productCode && Number.isInteger(l.quantity) && l.quantity > 0 && Number(l.unitPrice) >= 0);
}

describe('load generator run (stub intake)', () => {
  it('sends every planned order and records the expected answers', async () => {
    const load = { ...config.load, totalOrders: 400, peakHourOrders: 120, peakLastQuarterOrders: 50, peakFullBatches: 1, chainInvalidRate: 0.05, dropResponseRate: 0.02 };
    const catalogue = new Catalogue(config.seed, config.warehouse.catalogueSize, config.warehouse.discontinuedShare);
    const plan = buildPlan({ load, seed: config.seed, catalogue });
    const h = harness({ load });

    let n = 0;
    const byKey = new Map<string, string>();
    const orderNoFor = (key: string) => {
      if (!byKey.has(key)) byKey.set(key, `N-${++n}`);
      return byKey.get(key)!;
    };
    h.transport.onOrder = (req: SingleOrderRequest, clientRef) => ({
      status: 202,
      body: { orderNo: orderNoFor(req.tabletOrderId ? `rep|${req.repId}|${req.tabletOrderId}` : `portal|${clientRef}`), state: 'ACCEPTED' },
    });
    h.transport.onBatch = (req) => ({
      status: 200,
      body: {
        results: req.orders.map((o) =>
          structurallyValid(o.lines)
            ? { poNumber: o.poNumber, outcome: 'accepted', orderNo: orderNoFor(`chain|${o.retailerId}|${o.poNumber}`), state: 'ACCEPTED' }
            : { poNumber: o.poNumber, outcome: 'rejected', reasons: ['structurally invalid'] },
        ),
      },
    });

    await h.run((ctx) => runPlan({ ...ctx }, plan));

    const ledgerOrders = h.ledger.entries.filter((e): e is LedgerOrder => e.type === 'order');
    const attemptsByRef = new Map<string, LedgerAttempt[]>();
    for (const e of h.ledger.entries) if (e.type === 'attempt') attemptsByRef.set(e.ref, [...(attemptsByRef.get(e.ref) ?? []), e]);

    // Every planned order, plus each correction of a rejected chain order.
    const intakeRejects = plan.orders.filter((o) => o.expected === 'intake-reject');
    expect(intakeRejects.length).toBeGreaterThan(0);
    expect(ledgerOrders).toHaveLength(plan.orders.length + intakeRejects.length);
    for (const lo of ledgerOrders) {
      const answers = (attemptsByRef.get(lo.ref) ?? []).filter((a) => !a.droppedByClient).map((a) => a.answer.outcome);
      if (lo.expected === 'intake-reject') expect(answers).toContain('rejected');
      else expect(answers).toContain('accepted');
    }
    // The same logical order always got the same order number (keys and refs held).
    for (const [ref, list] of attemptsByRef) {
      const nos = new Set(list.map((a) => a.answer.orderNo).filter(Boolean));
      expect(nos.size, ref).toBeLessThanOrEqual(1);
    }
  });
});
