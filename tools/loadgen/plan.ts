// The load plan: every logical order of the replayed quarter end, decided up front from SEED.
// Client behaviour at run time (retries, dropped answers, re-entries on DELAYED) is in clients/.
import { CALENDAR, virtualAt, type LoadProfileConfig } from '../../src/config/index.ts';
import { childRng, intBetween, pick, type Rng } from '../../sim/random.ts';
import { Catalogue, type OrderLine, type Product } from '../../sim/warehouse/catalogue.ts';
import type { Expected, Intent, Source } from './ledger.ts';

export interface PlannedOrder {
  ref: string;
  source: Source;
  intent: Intent;
  expected: Expected;
  retailerId: string;
  repId?: string;
  chainId?: string;
  clientKey?: string;
  relatedRef?: string;
  /** When the order was created (tablet time for offline reps). Order-count profile uses this. */
  createdAt: number;
  /** When it first reaches the client's send logic. Equal to createdAt unless offline. */
  sendAt: number;
  lines: OrderLine[];
  plantedFault?: string;
  offline?: boolean;
  /** Rep: the first answer is lost and the tablet goes offline; it replays at this time. */
  lostResponseReplayAt?: number;
  /** Portal: the user clicks twice within seconds even though the page answered. */
  doubleClick?: boolean;
  batchId?: string;
  /** Chain intake-reject: the corrected order sent after the rejection is seen. */
  correctionRef?: string;
}

export interface PlannedBatch {
  batchId: string;
  chainId: string;
  sendAt: number;
  refs: string[];
}

export interface LoadPlan {
  seed: number;
  orders: PlannedOrder[];
  batches: PlannedBatch[];
  /** Orders only sent in reaction to something (corrections); keyed by ref. */
  reactive: Map<string, PlannedOrder>;
}

const HOURLY_WEIGHTS: Record<number, number> = {
  7: 0.5, 8: 1.0, 9: 1.3, 10: 1.4, 11: 1.3, 12: 0.8, 13: 1.0, 14: 1.2, 15: 1.3, 16: 1.2, 17: 1.0, 18: 0.6,
};
const MIN = 60_000;
const HOUR = 3_600_000;
const PEAK_START = '16:00';
const PEAK_BURST = '16:45';
const PEAK_END = '17:00';

export interface PlanOptions {
  load: LoadProfileConfig;
  seed: number;
  catalogue: Catalogue;
}

/** Split `n` over weighted buckets (largest remainder), so counts add up exactly. */
function allocate(n: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => (n * w) / total);
  const counts = raw.map(Math.floor);
  let rest = n - counts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {
    if (rest-- <= 0) break;
    counts[i]!++;
  }
  return counts;
}

function uniformTimes(rng: Rng, n: number, from: number, to: number): number[] {
  return Array.from({ length: n }, () => Math.floor(from + rng() * (to - from)));
}

/** Arrival (creation) times of all new orders: A13 profile + the stated peak hour. */
export function arrivalTimes(rng: Rng, load: LoadProfileConfig): number[] {
  const day1 = Math.round(load.totalOrders * load.day1Share);
  const day2Rest = load.totalOrders - day1 - load.peakHourOrders;
  const hours = Object.keys(HOURLY_WEIGHTS).map(Number);
  const times: number[] = [];

  const d1 = allocate(day1, hours.map((h) => HOURLY_WEIGHTS[h]!));
  hours.forEach((h, i) => times.push(...uniformTimes(rng, d1[i]!, virtualAt(CALENDAR.day1, `${h}:00`.padStart(5, '0')), virtualAt(CALENDAR.day1, `${h}:00`.padStart(5, '0')) + HOUR)));

  const day2Hours = hours.filter((h) => h !== 16);
  const d2 = allocate(day2Rest, day2Hours.map((h) => HOURLY_WEIGHTS[h]!));
  day2Hours.forEach((h, i) => times.push(...uniformTimes(rng, d2[i]!, virtualAt(CALENDAR.day2, `${h}:00`.padStart(5, '0')), virtualAt(CALENDAR.day2, `${h}:00`.padStart(5, '0')) + HOUR)));

  const burst = load.peakLastQuarterOrders;
  times.push(...uniformTimes(rng, load.peakHourOrders - burst, virtualAt(CALENDAR.day2, PEAK_START), virtualAt(CALENDAR.day2, PEAK_BURST)));
  times.push(...uniformTimes(rng, burst, virtualAt(CALENDAR.day2, PEAK_BURST), virtualAt(CALENDAR.day2, PEAK_END)));
  return times.sort((a, b) => a - b);
}

const retailerId = (n: number) => `R-${String(n).padStart(4, '0')}`;

function validLines(rng: Rng, products: Product[], count: number): OrderLine[] {
  const chosen = new Set<number>();
  const lines: OrderLine[] = [];
  while (lines.length < count && chosen.size < products.length) {
    const i = Math.floor(rng() * products.length);
    if (chosen.has(i)) continue;
    chosen.add(i);
    const p = products[i]!;
    const maxPacks = Math.max(1, Math.min(20, Math.floor(p.maxQuantity / p.packSize)));
    const promo = p.promotions.length && rng() < 0.1 ? pick(rng, p.promotions) : null;
    lines.push({ productCode: p.code, quantity: p.packSize * intBetween(rng, 1, maxPacks), unitPrice: p.unitPrice, promotionCode: promo });
  }
  return lines;
}

/** Make the order one the warehouse rejects (422), deterministically. */
function plantWarehouseFault(rng: Rng, lines: OrderLine[], catalogue: Catalogue): string {
  const i = Math.floor(rng() * lines.length);
  const line = lines[i]!;
  const product = catalogue.get(line.productCode)!;
  const discontinued = catalogue.products.filter((p) => p.discontinued);
  const options = ['UNKNOWN_PRODUCT', 'PRICE_MISMATCH', 'PROMOTION_INVALID', 'QUANTITY_NOT_ALLOWED'];
  if (discontinued.length) options.push('DISCONTINUED_PRODUCT');
  const fault = pick(rng, options);
  switch (fault) {
    case 'UNKNOWN_PRODUCT':
      lines[i] = { ...line, productCode: `NK-9${String(intBetween(rng, 0, 9999)).padStart(4, '0')}` };
      break;
    case 'PRICE_MISMATCH':
      lines[i] = { ...line, unitPrice: (Number(product.unitPrice) + 0.11).toFixed(2) };
      break;
    case 'PROMOTION_INVALID':
      lines[i] = { ...line, promotionCode: 'NOT-A-PROMO' };
      break;
    case 'QUANTITY_NOT_ALLOWED':
      lines[i] = { ...line, quantity: product.packSize > 1 ? product.packSize + 1 : product.maxQuantity + 1 };
      break;
    case 'DISCONTINUED_PRODUCT': {
      const d = pick(rng, discontinued);
      lines[i] = { productCode: d.code, quantity: d.packSize, unitPrice: d.unitPrice, promotionCode: null };
      break;
    }
  }
  return fault;
}

/** Make the order structurally invalid, so intake must reject it with a reason. */
function plantStructuralFault(rng: Rng, lines: OrderLine[]): { lines: OrderLine[]; fault: string } {
  const fault = pick(rng, ['QUANTITY_NOT_POSITIVE', 'PRODUCT_CODE_MISSING', 'PRICE_NEGATIVE', 'NO_LINES']);
  const i = Math.floor(rng() * lines.length);
  const copy = lines.map((l) => ({ ...l }));
  if (fault === 'NO_LINES') return { lines: [], fault };
  if (fault === 'QUANTITY_NOT_POSITIVE') copy[i]!.quantity = 0;
  if (fault === 'PRODUCT_CODE_MISSING') copy[i]!.productCode = '';
  if (fault === 'PRICE_NEGATIVE') copy[i]!.unitPrice = '-1.00';
  return { lines: copy, fault };
}

function lineCount(rng: Rng, source: Source, max: number): number {
  if (source === 'chain') return Math.min(max, rng() < 0.03 ? intBetween(rng, 400, 500) : intBetween(rng, 20, 150));
  if (source === 'rep') return intBetween(rng, 3, 40);
  return intBetween(rng, 1, 25);
}

export function buildPlan(opts: PlanOptions): LoadPlan {
  const { load, seed, catalogue } = opts;
  const rng = childRng(seed, 'plan');
  const active = catalogue.products.filter((p) => !p.discontinued);
  const chainBatchIntervalMs = load.chainBatchIntervalMs;
  const correctionDelayMs = load.correctionDelayMs;

  const independents = Array.from({ length: load.retailers - load.chainOutlets }, (_, i) => load.chainOutlets + 1 + i);
  let seq = 0;
  const nextRef = () => `L-${String(++seq).padStart(6, '0')}`;
  const tabletSeq = new Map<string, number>();
  const nextTabletId = (rep: string) => {
    const n = (tabletSeq.get(rep) ?? 0) + 1;
    tabletSeq.set(rep, n);
    return `T-${rep}-${String(n).padStart(6, '0')}`;
  };
  const poSeq = new Map<string, number>();
  const nextPo = (chain: string) => {
    const n = (poSeq.get(chain) ?? 0) + 1;
    poSeq.set(chain, n);
    return `${chain}-PO-${String(n).padStart(6, '0')}`;
  };

  const orders: PlannedOrder[] = [];
  const reactive = new Map<string, PlannedOrder>();

  // Full batches in the burst: some arrivals in the last 15 minutes are taken by chains that
  // send exactly maxOrdersPerBatchSent orders in one request (the first at maximum size).
  const times = arrivalTimes(rng, load);
  const burstFrom = virtualAt(CALENDAR.day2, PEAK_BURST);
  const burstTo = virtualAt(CALENDAR.day2, PEAK_END);
  const burstIdx = times.map((t, i) => [t, i] as const).filter(([t]) => t >= burstFrom && t < burstTo).map(([, i]) => i);
  const forced = new Map<number, { chain: string; batchKey: string; maxSize: boolean }>();
  for (let b = 0; b < load.peakFullBatches && burstIdx.length >= load.maxOrdersPerBatchSent; b++) {
    const chain = `CH-${(b % load.chains) + 1}`;
    for (let k = 0; k < load.maxOrdersPerBatchSent; k++) {
      const i = burstIdx.splice(Math.floor(rng() * burstIdx.length), 1)[0]!;
      forced.set(i, { chain, batchKey: `full-${b}`, maxSize: b === 0 });
    }
  }

  for (const [index, t] of times.entries()) {
    const full = forced.get(index);
    const roll = rng();
    const source: Source = full ? 'chain' : roll < load.shareRep ? 'rep' : roll < load.shareRep + load.shareChain ? 'chain' : 'portal';
    const count = full?.maxSize ? Math.min(load.maxLinesSent, intBetween(rng, 400, 500)) : lineCount(rng, source, load.maxLinesSent);
    let lines = validLines(rng, active, count);
    const order: PlannedOrder = { ref: nextRef(), source, intent: 'new', expected: 'deliver', retailerId: '', createdAt: t, sendAt: t, lines };
    if (full) order.batchId = full.batchKey;

    if (source === 'chain') {
      const chainNo = full ? Number(full.chain.slice(3)) : 0;
      const outlet = full
        ? chainNo + load.chains * intBetween(rng, 0, Math.floor((load.chainOutlets - chainNo) / load.chains))
        : intBetween(rng, 1, load.chainOutlets);
      order.retailerId = retailerId(outlet);
      order.chainId = `CH-${((outlet - 1) % load.chains) + 1}`;
      order.clientKey = nextPo(order.chainId);
    } else {
      const outlet = pick(rng, independents);
      order.retailerId = retailerId(outlet);
      if (source === 'rep') {
        order.repId = `REP-${String((outlet % load.reps) + 1).padStart(2, '0')}`;
        order.clientKey = nextTabletId(order.repId);
      }
    }

    if (source === 'chain' && rng() < load.chainInvalidRate) {
      const planted = plantStructuralFault(rng, lines);
      order.lines = planted.lines;
      order.expected = 'intake-reject';
      order.plantedFault = planted.fault;
      const corrected: PlannedOrder = {
        ref: nextRef(),
        source: 'chain',
        intent: 'corrected',
        expected: 'deliver',
        retailerId: order.retailerId,
        chainId: order.chainId!,
        clientKey: nextPo(order.chainId!),
        relatedRef: order.ref,
        createdAt: t + correctionDelayMs,
        sendAt: t + correctionDelayMs,
        lines,
      };
      order.correctionRef = corrected.ref;
      reactive.set(corrected.ref, corrected);
    } else if (rng() < load.warehouseRejectRate) {
      order.plantedFault = plantWarehouseFault(rng, lines, catalogue);
      order.expected = 'warehouse-reject';
    }

    if (source === 'rep') {
      if (rng() < load.offlineReplayRate) {
        order.offline = true;
        order.sendAt = t + Math.floor(HOUR + rng() * (load.offlineMaxMs - HOUR));
      } else if (rng() < load.lostResponseReplayRate) {
        order.lostResponseReplayAt = t + Math.floor(2 * HOUR + rng() * (load.offlineMaxMs - 2 * HOUR));
      }
    }
    if (source === 'portal' && rng() < load.portalReclickRate) order.doubleClick = true;
    orders.push(order);
  }

  // Genuine identical top-ups (rep and portal): > 10 minutes after a normal order, same day,
  // plus some after orders that will be DELAYED by the scheduled outage (16:40-17:00, A1).
  const candidates = orders.filter((o) => o.source !== 'chain' && o.expected === 'deliver' && !o.offline && !o.lostResponseReplayAt);
  const topUp = (original: PlannedOrder, at: number) => {
    const t: PlannedOrder = {
      ref: nextRef(),
      source: original.source,
      intent: 'top-up',
      expected: 'deliver',
      retailerId: original.retailerId,
      relatedRef: original.ref,
      createdAt: at,
      sendAt: at,
      lines: original.lines.map((l) => ({ ...l })),
      ...(original.repId ? { repId: original.repId, clientKey: nextTabletId(original.repId) } : {}),
    };
    orders.push(t);
  };
  for (const o of candidates) {
    if (rng() >= load.topUpRate) continue;
    const at = o.createdAt + Math.floor(20 * MIN + rng() * 4 * HOUR);
    const dayEnd = virtualAt(new Date(o.createdAt + 3_600_000).toISOString().slice(0, 10), '19:00');
    if (at < dayEnd) topUp(o, at);
  }
  const outageFrom = virtualAt(CALENDAR.day2, '16:40');
  const outageTo = virtualAt(CALENDAR.day2, '16:55');
  const delayedCandidates = candidates.filter((o) => o.createdAt >= outageFrom && o.createdAt < outageTo);
  for (let i = 0; i < load.topUpsAfterDelayed && delayedCandidates.length; i++) {
    const o = delayedCandidates.splice(Math.floor(rng() * delayedCandidates.length), 1)[0]!;
    topUp(o, o.createdAt + Math.floor(25 * MIN + rng() * 15 * MIN));
  }

  orders.sort((a, b) => a.sendAt - b.sendAt || a.ref.localeCompare(b.ref));

  // Chain batches: per chain, orders arriving within the batch interval go in one request
  // (at most maxOrdersPerBatchSent), sent when its last order arrives.
  const batches: PlannedBatch[] = [];
  const open = new Map<string, PlannedBatch & { openedAt: number }>();
  let batchSeq = 0;
  const fullBatches = new Map<string, PlannedBatch>();
  for (const o of orders) {
    if (o.source !== 'chain') continue;
    const chain = o.chainId!;
    if (o.batchId?.startsWith('full-')) {
      let fb = fullBatches.get(o.batchId);
      if (!fb) {
        fb = { batchId: `B-${String(++batchSeq).padStart(5, '0')}`, chainId: chain, sendAt: o.sendAt, refs: [] };
        fullBatches.set(o.batchId, fb);
        batches.push(fb);
      }
      fb.refs.push(o.ref);
      fb.sendAt = Math.max(fb.sendAt, o.sendAt);
      o.batchId = fb.batchId;
      continue;
    }
    let b = open.get(chain);
    if (!b || o.sendAt - b.openedAt > chainBatchIntervalMs || b.refs.length >= load.maxOrdersPerBatchSent) {
      b = { batchId: `B-${String(++batchSeq).padStart(5, '0')}`, chainId: chain, sendAt: o.sendAt, refs: [], openedAt: o.sendAt };
      open.set(chain, b);
      batches.push(b);
    }
    b.refs.push(o.ref);
    b.sendAt = o.sendAt;
    o.batchId = b.batchId;
  }
  for (const b of batches) delete (b as Partial<{ openedAt: number }>).openedAt;
  batches.sort((a, b) => a.sendAt - b.sendAt);

  return { seed, orders, batches, reactive };
}

/** When each order reaches intake for the first time (chain orders: their batch). */
export function intakeArrival(plan: LoadPlan): Map<string, number> {
  const batchAt = new Map(plan.batches.map((b) => [b.batchId, b.sendAt]));
  return new Map(plan.orders.map((o) => [o.ref, o.batchId ? batchAt.get(o.batchId)! : o.sendAt]));
}

/**
 * The part of a plan that reaches intake in [from, to): single orders by their first send,
 * chain batches by their send time (with all their orders). Corrections stay reactive.
 */
export function sliceByArrival(plan: LoadPlan, from: number, to: number): LoadPlan {
  const inWindow = (t: number) => t >= from && t < to;
  const batches = plan.batches.filter((b) => inWindow(b.sendAt));
  const batchRefs = new Set(batches.flatMap((b) => b.refs));
  const orders = plan.orders.filter((o) => (o.batchId ? batchRefs.has(o.ref) : inWindow(o.sendAt)));
  return { seed: plan.seed, orders, batches, reactive: plan.reactive };
}

export function summarisePlan(plan: LoadPlan) {
  const count = <T extends string>(xs: T[]) => xs.reduce<Record<string, number>>((acc, x) => ((acc[x] = (acc[x] ?? 0) + 1), acc), {});
  const news = plan.orders.filter((o) => o.intent === 'new');
  const arrival = intakeArrival(plan);
  const between = (from: string, to: string, at: (o: PlannedOrder) => number) =>
    news.filter((o) => at(o) >= virtualAt(CALENDAR.day2, from) && at(o) < virtualAt(CALENDAR.day2, to)).length;
  const batchSizes = plan.batches.map((b) => b.refs.length);
  return {
    seed: plan.seed,
    newOrders: news.length,
    logicalOrders: plan.orders.length,
    reactiveCorrections: plan.reactive.size,
    bySource: count(plan.orders.map((o) => o.source)),
    byIntent: count(plan.orders.map((o) => o.intent)),
    byExpected: count(plan.orders.map((o) => o.expected)),
    plantedFaults: count(plan.orders.filter((o) => o.plantedFault).map((o) => o.plantedFault!)),
    peakHour: {
      createdInPeakHour: between(PEAK_START, PEAK_END, (o) => o.createdAt),
      createdInLast15Min: between(PEAK_BURST, PEAK_END, (o) => o.createdAt),
      reachingIntakeInPeakHour: between(PEAK_START, PEAK_END, (o) => arrival.get(o.ref)!),
      reachingIntakeInLast15Min: between(PEAK_BURST, PEAK_END, (o) => arrival.get(o.ref)!),
    },
    offlineReplays: plan.orders.filter((o) => o.offline).length,
    lostResponseReplays: plan.orders.filter((o) => o.lostResponseReplayAt).length,
    portalDoubleClicks: plan.orders.filter((o) => o.doubleClick).length,
    chainBatches: { count: batchSizes.length, maxOrders: Math.max(...batchSizes), meanOrders: +(batchSizes.reduce((a, b) => a + b, 0) / batchSizes.length).toFixed(1) },
    maxLinesPerOrder: Math.max(...plan.orders.map((o) => o.lines.length)),
    lastSendAt: new Date(Math.max(...plan.orders.map((o) => o.lostResponseReplayAt ?? o.sendAt))).toISOString(),
  };
}
