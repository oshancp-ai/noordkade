// In-process intake on a throwaway database, with a fake real-time source at speed 1 so tests
// can move virtual time exactly (10-minute rule, 96 h lookback, key purge).
import { loadConfig, type Config } from '../../src/config/index.ts';
import { parseSchedule } from '../../src/config/schedule.ts';
import { Clock, FakeSource } from '../../src/clock/index.ts';
import { buildIntake, type IntakeApp } from '../../src/intake/app.ts';
import type { BeforeCommit } from '../../src/intake/submit.ts';
import { createTestDb, type TestDb } from '../db/helpers.ts';
import { parseMetrics, type Sample } from '../metrics/parse.ts';

export const T0 = Date.parse('2026-12-31T16:00:00+01:00');
export const MIN = 60_000;

export interface Harness {
  app: IntakeApp;
  db: TestDb;
  clock: Clock;
  source: FakeSource;
  config: Config;
  faults: { beforeCommit?: BeforeCommit };
  advance: (virtualMs: number) => Promise<void>;
  post: (body: unknown, clientRef?: string) => Promise<{ status: number; body: any }>;
  batch: (body: unknown) => Promise<{ status: number; body: any }>;
  get: (url: string) => Promise<{ status: number; body: any }>;
  /** GET /metrics, parsed. */
  metrics: () => Promise<Sample[]>;
  close: () => Promise<void>;
}

export async function startIntake(overrides: Partial<Config['intake']> = {}): Promise<Harness> {
  const db = await createTestDb();
  const base = loadConfig({});
  const config: Config = { ...base, intake: { ...base.intake, ...overrides } };
  const source = new FakeSource(T0);
  const clock = new Clock(parseSchedule({ name: 'test', segments: [{ from: new Date(T0).toISOString(), speed: 1 }] }), T0, source);
  const faults: { beforeCommit?: BeforeCommit } = {};
  const app = buildIntake({
    config,
    pool: db.pool,
    clock,
    faults: { beforeCommit: (input) => faults.beforeCommit?.(input) },
  });
  await app.ready();
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }), headers });
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
  };
  return {
    app,
    db,
    clock,
    source,
    config,
    faults,
    advance: (ms) => source.advanceBy(ms),
    post: (body, clientRef) => call('POST', '/orders', body, clientRef ? { 'x-client-ref': clientRef } : {}),
    batch: (body) => call('POST', '/chain-batches', body),
    get: (url) => call('GET', url),
    metrics: async () => {
      const res = await app.inject({ method: 'GET', url: '/metrics' });
      if (res.statusCode !== 200) throw new Error(`/metrics answered ${res.statusCode}`);
      return parseMetrics(res.body);
    },
    close: async () => {
      await app.close();
      await db.drop();
    },
  };
}

export const line = (i: number, over: Record<string, unknown> = {}) => ({
  productCode: `NK-${String(i).padStart(5, '0')}`,
  quantity: 2 + (i % 5),
  unitPrice: `${(i % 40) + 1}.35`,
  promotionCode: null,
  ...over,
});
export const lines = (n: number, offset = 0) => Array.from({ length: n }, (_, i) => line(i + 1 + offset));

export const rep = (tabletOrderId: string, over: Record<string, unknown> = {}) => ({
  source: 'rep',
  retailerId: 'R-0001',
  repId: 'REP-01',
  tabletOrderId,
  clientCreatedAt: '2026-12-31T15:58:00+01:00',
  lines: lines(3),
  ...over,
});
export const portal = (over: Record<string, unknown> = {}) => ({ source: 'portal', retailerId: 'R-0001', lines: lines(3), ...over });
export const chainOrder = (poNumber: string, over: Record<string, unknown> = {}) => ({
  retailerId: 'R-0100',
  poNumber,
  clientRef: `L-${poNumber}`,
  lines: lines(3),
  ...over,
});

export async function count(db: TestDb, table: 'orders' | 'outbox' | 'idempotency_keys' | 'order_lines', where = 'true', params: unknown[] = []): Promise<number> {
  const { rows } = await db.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE ${where}`, params);
  return Number(rows[0]!.n);
}

/** Stand-in for the relay (Step 3): set an order's state directly. */
export async function setState(db: TestDb, orderNo: string, fields: { state?: string; delayedAt?: number; fulfilledAt?: number; failureCode?: string; failureText?: string }) {
  await db.pool.query(
    `UPDATE orders SET state = COALESCE($2, state), delayed_at = COALESCE($3, delayed_at), fulfilled_at = COALESCE($4, fulfilled_at),
            failure_code = COALESCE($5, failure_code), failure_text = COALESCE($6, failure_text)
      WHERE order_no = $1`,
    [
      orderNo,
      fields.state ?? null,
      fields.delayedAt === undefined ? null : new Date(fields.delayedAt),
      fields.fulfilledAt === undefined ? null : new Date(fields.fulfilledAt),
      fields.failureCode ?? null,
      fields.failureText ?? null,
    ],
  );
}
