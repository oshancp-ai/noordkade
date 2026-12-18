// The load plan: volumes from the brief and REQUIREMENTS (~7,000 orders, 900 in the peak hour,
// ~300 in its last 15 minutes, ~1% warehouse rejections, chain batches up to 50) and the shape
// of the special orders.
import { describe, expect, it } from 'vitest';
import { loadConfig, virtualAt } from '../../src/config/index.ts';
import { Catalogue } from '../../sim/warehouse/catalogue.ts';
import { buildPlan, intakeArrival, sliceByArrival, summarisePlan } from '../../tools/loadgen/plan.ts';

const config = loadConfig({});
const catalogue = new Catalogue(config.seed, config.warehouse.catalogueSize, config.warehouse.discontinuedShare);
const plan = buildPlan({ load: config.load, seed: config.seed, catalogue });
const summary = summarisePlan(plan);
const byRef = new Map(plan.orders.map((o) => [o.ref, o]));

describe('load plan volumes', () => {
  it('creates exactly 7,000 new orders over the two days (A10)', () => {
    expect(summary.newOrders).toBe(7000);
    const day1 = virtualAt('2026-12-30', '00:00');
    const end = virtualAt('2027-01-01', '00:00');
    expect(plan.orders.filter((o) => o.intent === 'new').every((o) => o.createdAt >= day1 && o.createdAt < end)).toBe(true);
  });

  it('creates 900 in day 2 16:00-17:00 with 300 in the last 15 minutes', () => {
    expect(summary.peakHour.createdInPeakHour).toBe(900);
    expect(summary.peakHour.createdInLast15Min).toBe(300);
  });

  it('reaches intake with roughly the same peak shape once chain batching is applied', () => {
    expect(summary.peakHour.reachingIntakeInPeakHour).toBeGreaterThanOrEqual(855); // 900 - 5%
    expect(summary.peakHour.reachingIntakeInLast15Min).toBeGreaterThanOrEqual(270);
    expect(summary.peakHour.reachingIntakeInLast15Min).toBeLessThanOrEqual(330);
  });

  it('plants ~1% warehouse rejections and some structurally invalid chain orders', () => {
    const warehouseRejects = plan.orders.filter((o) => o.expected === 'warehouse-reject').length;
    expect(warehouseRejects / summary.newOrders).toBeGreaterThan(0.007);
    expect(warehouseRejects / summary.newOrders).toBeLessThan(0.015);
    const intakeRejects = plan.orders.filter((o) => o.expected === 'intake-reject');
    expect(intakeRejects.length).toBeGreaterThan(0);
    expect(intakeRejects.every((o) => o.source === 'chain' && o.correctionRef && plan.reactive.has(o.correctionRef))).toBe(true);
  });

  it('every planted warehouse fault is one the simulator actually rejects, and no valid order is', () => {
    for (const o of plan.orders) {
      const judged = catalogue.judge(o.lines);
      if (o.expected === 'warehouse-reject') expect(judged?.code).toBe(o.plantedFault);
      if (o.expected === 'deliver') expect(judged).toBeNull();
    }
    for (const c of plan.reactive.values()) expect(catalogue.judge(c.lines)).toBeNull();
  });

  it('follows the source mix (A14)', () => {
    const n = plan.orders.length;
    expect(summary.bySource.rep! / n).toBeCloseTo(0.5, 1);
    expect(summary.bySource.chain! / n).toBeCloseTo(0.3, 1);
    expect(summary.bySource.portal! / n).toBeCloseTo(0.2, 1);
  });
});

describe('load plan shape', () => {
  it('chain batches hold at most 50 orders of one chain, and two full batches land in the last 15 minutes', () => {
    for (const b of plan.batches) {
      expect(b.refs.length).toBeLessThanOrEqual(50);
      expect(new Set(b.refs.map((r) => byRef.get(r)!.chainId))).toEqual(new Set([b.chainId]));
    }
    const burst = plan.batches.filter((b) => b.refs.length === 50);
    expect(burst).toHaveLength(2);
    for (const b of burst) {
      expect(b.sendAt).toBeGreaterThanOrEqual(virtualAt('2026-12-31', '16:45'));
      expect(b.sendAt).toBeLessThan(virtualAt('2026-12-31', '17:00'));
    }
    const biggest = Math.max(...plan.batches.map((b) => b.refs.reduce((n, r) => n + byRef.get(r)!.lines.length, 0)));
    expect(biggest).toBeGreaterThan(50 * 400); // the largest batch: 50 orders of 400-500 lines
  });

  it('never sends more than ~500 lines in one order', () => {
    expect(summary.maxLinesPerOrder).toBeLessThanOrEqual(500);
  });

  it('client keys are unique per scope (PO per retailer, tablet ID per rep)', () => {
    const keys = [...plan.orders, ...plan.reactive.values()]
      .filter((o) => o.clientKey)
      .map((o) => (o.source === 'rep' ? `rep|${o.repId}|${o.clientKey}` : `chain|${o.retailerId}|${o.clientKey}`));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('top-ups repeat an earlier order of the same retailer exactly, more than 10 minutes later', () => {
    const topUps = plan.orders.filter((o) => o.intent === 'top-up');
    expect(topUps.length).toBeGreaterThan(0);
    for (const t of topUps) {
      const original = byRef.get(t.relatedRef!)!;
      expect(t.retailerId).toBe(original.retailerId);
      expect(t.lines).toEqual(original.lines);
      expect(t.createdAt - original.createdAt).toBeGreaterThan(10 * 60_000);
    }
    // Some top-ups follow orders that the outage (day 2 16:40-17:00) will delay.
    const afterDelayed = topUps.filter((t) => byRef.get(t.relatedRef!)!.createdAt >= virtualAt('2026-12-31', '16:40'));
    expect(afterDelayed.length).toBeGreaterThanOrEqual(config.load.topUpsAfterDelayed);
  });

  it('offline tablets replay within 3 days of creation', () => {
    for (const o of plan.orders.filter((x) => x.offline || x.lostResponseReplayAt)) {
      const replayAt = o.lostResponseReplayAt ?? o.sendAt;
      expect(replayAt - o.createdAt).toBeGreaterThan(0);
      expect(replayAt - o.createdAt).toBeLessThanOrEqual(config.load.offlineMaxMs);
    }
    expect(summary.offlineReplays).toBeGreaterThan(0);
    expect(summary.lostResponseReplays).toBeGreaterThan(0);
  });

  it('is deterministic for a seed and changes with it', () => {
    const again = buildPlan({ load: config.load, seed: config.seed, catalogue });
    expect(again.orders.map((o) => [o.ref, o.createdAt, o.lines.length])).toEqual(plan.orders.map((o) => [o.ref, o.createdAt, o.lines.length]));
    const other = buildPlan({ load: config.load, seed: config.seed + 1, catalogue });
    expect(other.orders.map((o) => o.createdAt)).not.toEqual(plan.orders.map((o) => o.createdAt));
  });
});

describe('slice by arrival (intake-only runs)', () => {
  it('keeps exactly the orders and batches that reach intake in the window, batches whole', () => {
    const from = virtualAt('2026-12-31', '16:00');
    const to = virtualAt('2026-12-31', '17:00');
    const slice = sliceByArrival(plan, from, to);
    const arrival = intakeArrival(plan);
    const expected = plan.orders.filter((o) => arrival.get(o.ref)! >= from && arrival.get(o.ref)! < to).map((o) => o.ref).sort();
    expect(slice.orders.map((o) => o.ref).sort()).toEqual(expected);
    expect(slice.batches.every((b) => b.sendAt >= from && b.sendAt < to)).toBe(true);
    const sliceRefs = new Set(slice.orders.map((o) => o.ref));
    expect(slice.batches.every((b) => b.refs.every((r) => sliceRefs.has(r)))).toBe(true);
  });
});
