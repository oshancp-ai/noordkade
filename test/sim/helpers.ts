import { loadConfig, type WarehouseConfig } from '../../src/config/index.ts';
import { parseSchedule } from '../../src/config/schedule.ts';
import { Clock, realNow, systemSource } from '../../src/clock/index.ts';
import { seededRng } from '../../sim/random.ts';
import type { Fault } from '../../sim/warehouse/behaviour.ts';
import { Catalogue, type OrderLine } from '../../sim/warehouse/catalogue.ts';
import { buildWarehouse, type Warehouse } from '../../sim/warehouse/server.ts';
import { WarehouseState } from '../../sim/warehouse/state.ts';

export interface SimHarness {
  url: string;
  clock: Clock;
  warehouse: Warehouse;
  state: WarehouseState;
  catalogue: Catalogue;
  cfg: WarehouseConfig;
  close: () => Promise<void>;
}

/** Start an in-process simulator on a random port with a fast clock. Random faults off by default. */
export async function startSim(opts: {
  speed: number;
  warehouse?: Partial<WarehouseConfig>;
  faultOverride?: (orderNo: string, attempt: number) => Fault | undefined;
  journalPath?: string | null;
  startAt?: string;
}): Promise<SimHarness> {
  const base = loadConfig({});
  const cfg: WarehouseConfig = { ...base.warehouse, failureRate: 0, outageMinutes: 0, ...opts.warehouse };
  const schedule = parseSchedule({
    name: 'test',
    segments: [{ from: opts.startAt ?? '2026-12-31T10:00:00+01:00', speed: opts.speed }],
  });
  const clock = new Clock(schedule, realNow(), systemSource);
  const state = new WarehouseState(opts.journalPath ?? null);
  const catalogue = new Catalogue(base.seed, cfg.catalogueSize, cfg.discontinuedShare);
  const warehouse = buildWarehouse({
    config: cfg,
    clock,
    state,
    catalogue,
    rng: seededRng(7),
    ...(opts.faultOverride ? { faultOverride: opts.faultOverride } : {}),
  });
  await warehouse.app.listen({ host: '127.0.0.1', port: 0 });
  const address = warehouse.app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    clock,
    warehouse,
    state,
    catalogue,
    cfg,
    close: async () => {
      warehouse.stopWatchers();
      await warehouse.app.close();
    },
  };
}

export function validLines(catalogue: Catalogue, count = 3): OrderLine[] {
  return catalogue.products
    .filter((p) => !p.discontinued)
    .slice(0, count)
    .map((p) => ({ productCode: p.code, quantity: p.packSize * 2, unitPrice: p.unitPrice, promotionCode: null }));
}

export interface CallResult {
  status: number | 'timeout';
  body?: unknown;
  retryAfter?: string | null;
}

/** POST an order with a VIRTUAL client timeout. */
export async function sendOrder(h: SimHarness, orderNo: string, lines: OrderLine[], timeoutMs = 20_000): Promise<CallResult> {
  try {
    const res = await fetch(`${h.url}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderNo, retailerId: 'R-0001', lines }),
      signal: h.clock.timeoutSignal(timeoutMs),
    });
    return { status: res.status, body: await res.json(), retryAfter: res.headers.get('retry-after') };
  } catch {
    return { status: 'timeout' };
  }
}

export async function lookup(h: SimHarness, orderNo: string, timeoutMs = 20_000): Promise<CallResult> {
  try {
    const res = await fetch(`${h.url}/orders/${orderNo}`, { signal: h.clock.timeoutSignal(timeoutMs) });
    return { status: res.status, body: await res.json() };
  } catch {
    return { status: 'timeout' };
  }
}
