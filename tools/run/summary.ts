// Run summary for the evidence: what the relay did, from the database, the simulator dump, the
// ledger and the customer-service actor's decisions.
//   npm run run:summary -- --run-id <id> [--db-url ...] [--sim-url ...] [--out file.json]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { realNow } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';
import { readLedger, type LedgerAttempt, type LedgerOrder } from '../loadgen/ledger.ts';
import { readSimUrl } from '../reconcile/read-sim.ts';
import { answeredButResent, reentryPhases, timeoutsBySegment, verifyWorkerKill, type WorkerKillReport } from './phases.ts';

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

// The real-time window (the schedule's speed-1 segment): peak-hour results are reported from it.
const rtSeg = config.schedule.segments.find((s) => s.speed === 1 && Number.isFinite(s.virtualTo));
type Point = { t: Date; backlog: number; delayed_open: number };
let realTime: Record<string, unknown> | null = null;
let series: Point[] = [];
let finalStates = new Map<string, string>();
if (rtSeg) {
  const from = new Date(rtSeg.virtualFrom);
  const to = new Date(rtSeg.virtualTo);
  const hourEnd = new Date(rtSeg.virtualFrom + 3_600_000);
  const peakAges = (await db.query<{ s: number }>(
    `SELECT extract(epoch FROM fulfilled_at - coalesce(released_at, accepted_at))::float8 AS s
       FROM orders WHERE state = 'FULFILLED' AND accepted_at >= $1 AND accepted_at < $2`,
    [from, hourEnd],
  )).rows.map((r) => r.s);
  const acceptedInHour = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE accepted_at >= $1 AND accepted_at < $2`, [from, hourEnd])).rows[0]!.n;
  // Every 10 s: orders waiting for the warehouse (open outbox rows) and DELAYED orders still open.
  series = (await db.query<Point>(
    `SELECT g.t,
            (SELECT count(*)::int FROM outbox o WHERE o.priority_at <= g.t AND (o.done_at IS NULL OR o.done_at > g.t)) AS backlog,
            (SELECT count(*)::int FROM orders r JOIN outbox o ON o.order_no = r.order_no
              WHERE r.delayed_at <= g.t AND (o.done_at IS NULL OR o.done_at > g.t)) AS delayed_open
       FROM generate_series($1::timestamptz, $2::timestamptz, interval '10 seconds') AS g(t)`,
    [from, to],
  )).rows;
  const peak = series.reduce((m, p) => (p.backlog > m.backlog ? p : m), series[0]!);
  const peakDelayed = series.reduce((m, p) => (p.delayed_open > m.delayed_open ? p : m), series[0]!);
  const lastDelayed = [...series].reverse().find((p) => p.delayed_open > 0);
  const delayedWindow = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE delayed_at >= $1 AND delayed_at < $2`, [from, to])).rows[0]!.n;
  realTime = {
    window: { from: from.toISOString(), to: to.toISOString(), speed: 1 },
    acceptedInPeakHour: acceptedInHour,
    fulfilmentSecondsPeakHour: { n: peakAges.length, p50: pct(peakAges, 0.5), p95: pct(peakAges, 0.95), p99: pct(peakAges, 0.99), max: pct(peakAges, 1) },
    largestBacklog: { orders: peak?.backlog ?? 0, atVirtual: peak?.t.toISOString() ?? null },
    delayedInWindow: delayedWindow,
    largestDelayedOpen: { orders: peakDelayed?.delayed_open ?? 0, atVirtual: peakDelayed?.t.toISOString() ?? null },
    lastDelayedOpenAtVirtual: lastDelayed ? lastDelayed.t.toISOString() : null,
  };
}
finalStates = new Map((await db.query<{ order_no: string; state: string }>(`SELECT order_no, state FROM orders`)).rows.map((r) => [r.order_no, r.state]));
await db.end();

const { dump } = await readSimUrl(simUrl);
const simAttempts = dump.orders.flatMap((o) => o.attempts.map((a) => a.outcome));
const ledger = existsSync(join(dir, 'ledger.jsonl')) ? readLedger(join(dir, 'ledger.jsonl')) : [];
const ledgerOrders = ledger.filter((e) => e.type === 'order') as Array<{ intent: string; expected: string; source: string }>;
const ledgerAttempts = ledger.filter((e): e is LedgerAttempt => e.type === 'attempt');
const cs = existsSync(join(dir, 'csactor.jsonl'))
  ? readFileSync(join(dir, 'csactor.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { decision: string; status: number })
  : [];

const jsonl = <T>(name: string): T[] =>
  existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as T) : [];

// Operations (scripted on-call): page seen -> lookups -> replay -> drained.
const oncall = jsonl<{ event: string; atVirtual: string; [k: string]: unknown }>('oncall.jsonl');
const replayEv = oncall.find((e) => e.event === 'replay');
const replayAt = replayEv ? Date.parse(replayEv.atVirtual) : null;
const drainedEv = replayAt === null ? undefined : oncall.find((e) => e.event === 'drained' && Date.parse(e.atVirtual) >= replayAt);
const drainedAt = drainedEv ? Date.parse(drainedEv.atVirtual) : null;

// Re-entries (scenario b), by when they first reached us relative to the replay.
const allOrders = ledger.filter((e) => e.type === 'order') as LedgerOrder[];
const byRef = new Map(allOrders.map((o) => [o.ref, o]));
const firstSent = new Map<string, number>();
for (const a of ledger) {
  if (a.type !== 'attempt') continue;
  const prev = firstSent.get(a.ref);
  if (prev === undefined || a.sentAtVirtual < prev) firstSent.set(a.ref, a.sentAtVirtual);
}
const reentries = reentryPhases(
  allOrders.filter((o) => o.intent === 're-entry' && firstSent.has(o.ref)).map((o) => ({ ref: o.ref, sentAt: firstSent.get(o.ref)! })),
  replayAt,
  drainedAt,
);
const csLines = jsonl<{ clientRef: string | null; decision: string; status: number }>('csactor.jsonl');
const heldDecisions = tally(csLines.map((d) => `${(d.clientRef && byRef.get(d.clientRef)?.intent) ?? 'unknown'} -> ${d.decision} ${d.status}`));

// Worker kill (scenario c).
const simByNo = new Map(dump.orders.map((o) => [o.orderNo, o]));
const kill = existsSync(join(dir, 'worker-kill.json')) ? (JSON.parse(readFileSync(join(dir, 'worker-kill.json'), 'utf8')) as WorkerKillReport & Record<string, unknown>) : null;
const killCheck = kill ? { ...kill, verification: verifyWorkerKill(kill, finalStates, simByNo) } : null;

// Timeouts per schedule segment: compression-only versus real time.
const killedOrders = new Set(kill?.leased.map((l) => l.orderNo) ?? []);
const timeouts = timeoutsBySegment(
  config.schedule.segments,
  ledgerAttempts.filter((a) => a.answer.outcome === 'no-answer').map((a) => ({ at: a.sentAtVirtual })),
  answeredButResent(dump.orders, killedOrders),
);

const summary = {
  runId,
  orders: { byState: Object.fromEntries(states.map((r) => [r.state, r.n])), bySource: Object.fromEntries(sources.map((r) => [r.source, r.n])) },
  delayedEver: delayed,
  schedule: { name: config.schedule.name, realStart: process.env.RUN_REAL_START ?? null },
  realTimeWindow: realTime,
  operations: { timeline: oncall, replayAtVirtual: replayEv?.atVirtual ?? null, drainedAtVirtual: drainedEv?.atVirtual ?? null, drainSeconds: replayAt !== null && drainedAt !== null ? (drainedAt - replayAt) / 1000 : null },
  reentries: { counts: reentries.counts, list: reentries.list.map((r) => ({ ...r, sentAtVirtual: new Date(r.sentAt).toISOString() })) },
  heldDecisionsByIntent: heldDecisions,
  workerKill: killCheck,
  timeouts,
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
