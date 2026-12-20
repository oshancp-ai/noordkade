// Run summary for the evidence: what the relay did, from the database, the simulator dump, the
// ledger and the customer-service actor's decisions.
//   npm run run:summary -- --run-id <id> [--db-url ...] [--sim-url ...] [--out file.json]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { realNow } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';
import { readLedger } from '../loadgen/ledger.ts';
import { readSimUrl } from '../reconcile/read-sim.ts';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const config = loadConfig(process.env, realNow);
const runId = arg('run-id', process.env.RUN_ID ?? 'dev')!;
const dbUrl = arg('db-url', config.databaseUrl)!;
const simUrl = arg('sim-url', config.warehouseUrl)!;
const dir = join(config.runDir, runId);

const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
};
const tally = (xs: string[]) => xs.reduce<Record<string, number>>((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {});

const db = new pg.Client({ connectionString: dbUrl });
await db.connect();
const states = (await db.query<{ state: string; n: number }>(`SELECT state, count(*)::int AS n FROM orders GROUP BY state ORDER BY state`)).rows;
const sources = (await db.query<{ source: string; n: number }>(`SELECT source, count(*)::int AS n FROM orders GROUP BY source ORDER BY source`)).rows;
const delayed = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE delayed_at IS NOT NULL`)).rows[0]!.n;
const released = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE released_at IS NOT NULL`)).rows[0]!.n;
const heldEver = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE held_of IS NOT NULL`)).rows[0]!.n;
const ages = (await db.query<{ s: number }>(
  `SELECT extract(epoch FROM fulfilled_at - coalesce(released_at, accepted_at))::float8 AS s FROM orders WHERE state = 'FULFILLED'`,
)).rows.map((r) => r.s);
const attempts = (await db.query<{ attempts: number; last_outcome: string | null }>(`SELECT attempts, last_outcome FROM outbox`)).rows;
const failed = tally((await db.query<{ c: string }>(`SELECT failure_code AS c FROM orders WHERE state = 'FAILED'`)).rows.map((r) => r.c));
await db.end();

const { dump } = await readSimUrl(simUrl);
const simAttempts = dump.orders.flatMap((o) => o.attempts.map((a) => a.outcome));
const ledger = existsSync(join(dir, 'ledger.jsonl')) ? readLedger(join(dir, 'ledger.jsonl')) : [];
const ledgerOrders = ledger.filter((e) => e.type === 'order') as Array<{ intent: string; expected: string; source: string }>;
const ledgerAttempts = ledger.filter((e) => e.type === 'attempt') as Array<{ answer: { httpStatus: number | null; outcome: string } }>;
const cs = existsSync(join(dir, 'csactor.jsonl'))
  ? readFileSync(join(dir, 'csactor.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { decision: string; status: number })
  : [];

const summary = {
  runId,
  orders: { byState: Object.fromEntries(states.map((r) => [r.state, r.n])), bySource: Object.fromEntries(sources.map((r) => [r.source, r.n])) },
  delayedEver: delayed,
  heldEver,
  customerService: { decisions: tally(cs.map((d) => `${d.decision} ${d.status}`)), released },
  failedByCode: failed,
  fulfilmentSeconds: { n: ages.length, p50: pct(ages, 0.5), p95: pct(ages, 0.95), p99: pct(ages, 0.99), max: pct(ages, 1) },
  warehouseCallsPerOrder: {
    outboxRows: attempts.length,
    mean: attempts.length ? attempts.reduce((s, r) => s + r.attempts, 0) / attempts.length : null,
    distribution: tally(attempts.map((r) => String(r.attempts))),
  },
  warehouse: {
    callsByOutcome: tally(simAttempts),
    ordersRecorded: dump.orders.filter((o) => o.recordedAt !== null).length,
    lateRecordNoops: dump.orders.reduce((s, o) => s + o.lateRecordNoops, 0),
    outageEvents: dump.outageEvents.length,
  },
  ledger: {
    logicalOrders: ledgerOrders.length,
    byIntent: tally(ledgerOrders.map((o) => o.intent)),
    byExpected: tally(ledgerOrders.map((o) => o.expected)),
    clientAnswers: tally(ledgerAttempts.map((a) => `${a.answer.httpStatus ?? 'none'} ${a.answer.outcome}`)),
    events: ledger.filter((e) => e.type === 'event').map((e) => (e as { name: string }).name),
  },
};
const out = arg('out');
if (out) writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
