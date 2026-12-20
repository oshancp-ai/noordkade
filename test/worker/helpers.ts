// Relay test harness: a throwaway database, the in-process warehouse simulator and intake, all
// on the simulator's clock (real timers at a fast speed), plus relays built on demand.
import { loadConfig, type Config, type RelayConfig, type WarehouseConfig } from '../../src/config/index.ts';
import { buildIntake, type IntakeApp } from '../../src/intake/app.ts';
import { Relay } from '../../src/worker/relay.ts';
import type { CallResult } from '../../src/worker/warehouse-client.ts';
import type { Fault } from '../../sim/warehouse/behaviour.ts';
import { createTestDb, type TestDb } from '../db/helpers.ts';
import { startSim, validLines, type SimHarness } from '../sim/helpers.ts';

export interface LogEntry {
  level: 'info' | 'warn' | 'error';
  obj: Record<string, unknown>;
  msg: string;
}

export interface RelayHarness {
  db: TestDb;
  sim: SimHarness;
  intake: IntakeApp;
  config: Config;
  logs: LogEntry[];
  calls: Array<{ orderNo: string; result: CallResult; at: number }>;
  relays: Relay[];
  startRelay: (over?: Partial<RelayConfig>) => Promise<Relay>;
  order: (retailerId: string, opts?: { lines?: unknown[]; source?: 'portal' | 'rep'; tabletOrderId?: string }) => Promise<{ orderNo: string; state: string }>;
  state: (orderNo: string) => Promise<{ state: string; delayed_at: Date | null; failure_code: string | null; fulfilled_at: Date | null }>;
  waitFor: (what: string, check: () => Promise<boolean>, realTimeoutMs?: number) => Promise<void>;
  records: (orderNo: string) => number;
  attempts: (orderNo: string) => number;
  close: () => Promise<void>;
}

export async function startRelayHarness(opts: {
  speed?: number;
  warehouse?: Partial<WarehouseConfig>;
  faultOverride?: (orderNo: string, attempt: number) => Fault | undefined;
} = {}): Promise<RelayHarness> {
  const db = await createTestDb(40);
  const sim = await startSim({ speed: opts.speed ?? 100, ...(opts.warehouse ? { warehouse: opts.warehouse } : {}), ...(opts.faultOverride ? { faultOverride: opts.faultOverride } : {}) });
  const config = loadConfig({});
  const intake = buildIntake({ config, pool: db.pool, clock: sim.clock });
  await intake.ready();
  const logs: LogEntry[] = [];
  const log = {
    info: (obj: object, msg: string) => logs.push({ level: 'info', obj: obj as Record<string, unknown>, msg }),
    warn: (obj: object, msg: string) => logs.push({ level: 'warn', obj: obj as Record<string, unknown>, msg }),
    error: (obj: object, msg: string) => logs.push({ level: 'error', obj: obj as Record<string, unknown>, msg }),
  };
  const calls: RelayHarness['calls'] = [];
  const relays: Relay[] = [];
  let n = 0;

  const h: RelayHarness = {
    db,
    sim,
    intake,
    config,
    logs,
    calls,
    relays,
    startRelay: async (over = {}) => {
      const relay = new Relay({
        pool: db.pool,
        clock: sim.clock,
        cfg: { ...config.relay, workerId: `test-worker-${++n}`, ...over },
        warehouseUrl: sim.url,
        log,
        listenUrl: db.url,
        onCall: (orderNo, result) => calls.push({ orderNo, result, at: sim.clock.now() }),
      });
      await relay.start();
      relays.push(relay);
      return relay;
    },
    order: async (retailerId, o = {}) => {
      const source = o.source ?? 'portal';
      const res = await intake.inject({
        method: 'POST',
        url: '/orders',
        payload: {
          source,
          retailerId,
          ...(source === 'rep' ? { repId: 'REP-W', tabletOrderId: o.tabletOrderId ?? `T-${retailerId}` } : {}),
          lines: o.lines ?? validLines(sim.catalogue),
        },
        headers: { 'x-client-ref': `ref-${retailerId}` },
      });
      if (res.statusCode !== 202) throw new Error(`intake answered ${res.statusCode}: ${res.body}`);
      return JSON.parse(res.body) as { orderNo: string; state: string };
    },
    state: async (orderNo) => {
      const { rows } = await db.pool.query(`SELECT state, delayed_at, failure_code, fulfilled_at FROM orders WHERE order_no = $1`, [orderNo]);
      return rows[0];
    },
    waitFor: async (what, check, realTimeoutMs = 20_000) => {
      const deadline = performance.now() + realTimeoutMs;
      while (performance.now() < deadline) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timed out waiting for: ${what}`);
    },
    records: (orderNo) => (sim.state.get(orderNo)?.recordedAt != null ? 1 : 0),
    attempts: (orderNo) => sim.state.get(orderNo)?.attempts.length ?? 0,
    close: async () => {
      await Promise.all(relays.map((r) => r.stop()));
      await intake.close();
      await sim.close();
      await db.drop();
    },
  };
  return h;
}

/** Lines the simulator's catalogue rejects with PRICE_MISMATCH (a planted 422). */
export function priceMismatchLines(sim: SimHarness) {
  return validLines(sim.catalogue, 2).map((l, i) => (i === 0 ? { ...l, unitPrice: '0.01' } : l));
}
