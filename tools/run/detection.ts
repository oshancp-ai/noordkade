// Step 4 detection report for a peak-hour run (tools/run/peak.sh): when on-call was paged
// against when a user could first see a problem, with the run's schedule and every alert.
//   RUN_SCHEDULE=peak RUN_REAL_START=<as the run> npm run run:detection -- --run-id <id> --out <base>
// Writes <base>.json and <base>.md. Exit 0 = paged before any user-visible problem.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { realNow } from '../../src/clock/index.ts';
import { TimeMapping } from '../../src/clock/mapping.ts';
import { loadConfig } from '../../src/config/index.ts';
import { readLedger, type LedgerAttempt } from '../loadgen/ledger.ts';
import type { AlertLine } from '../alertsink/sink.ts';
import { judge, type TimedEvent } from './judge.ts';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const config = loadConfig(process.env, realNow);
const runId = arg('run-id', process.env.RUN_ID ?? 'dev')!;
const out = arg('out', `docs/evidence/step-4-detection-${runId}`)!;
const dbUrl = arg('db-url', config.databaseUrl)!;
const simUrl = arg('sim-url', config.warehouseUrl)!;
const promUrl = arg('prometheus-url', 'http://localhost:9090')!;
const dir = join(config.runDir, runId);
const mapping = new TimeMapping(config.schedule, config.runRealStart);
const iso = (t: number | null | undefined) => (t === null || t === undefined ? null : new Date(t).toISOString());
const local = (t: number | null | undefined) =>
  t === null || t === undefined ? '—' : new Date(t).toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).slice(11, 19);
const readJsonl = <T>(path: string): T[] => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as T) : []);

// Outage: configured (A1), and as the simulator journaled it.
const dump = (await (await fetch(`${simUrl}/admin/dump`)).json()) as { outageEvents: Array<{ at: number; active: boolean; cause: string }> };
const runStartVirtual = mapping.toVirtual(config.runRealStart);
const outageEvents = dump.outageEvents.filter((e) => e.at >= runStartVirtual);
const outageStart = outageEvents.find((e) => e.active)?.at ?? config.warehouse.outageStart;
const outageEnd = outageEvents.find((e) => !e.active && e.at > outageStart)?.at ?? outageStart + config.warehouse.outageMinutes * 60_000;

// Pages (and every alert) from the sink.
const alerts = readJsonl<AlertLine>(join(dir, 'alerts.jsonl'));
const at = (s: string) => Date.parse(s);
const pages: TimedEvent[] = alerts.filter((a) => a.severity === 'page' && a.status === 'firing').map((a) => ({ at: at(a.receivedAtVirtual), what: a.alertname }));

// (a) What users saw.
const problems = readJsonl<{ atVirtual: string; kind: string; ref?: string; orderNo?: string }>(join(dir, 'problems.jsonl'));
const seen: TimedEvent[] = problems.map((p) => ({ at: at(p.atVirtual), what: `${p.kind}${p.orderNo ? ` ${p.orderNo}` : ''}${p.ref ? ` (${p.ref})` : ''}` }));

// (b) The earliest moments a problem was visible: DB and ledger.
const db = new pg.Client({ connectionString: dbUrl });
await db.connect();
const q = async (sql: string, params: unknown[] = []) => (await db.query<{ t: Date | null; what: string | null }>(sql, params)).rows[0];
const firstDelayed = async (from: number) =>
  q(`SELECT delayed_at AS t, order_no AS what FROM orders WHERE delayed_at >= $1 ORDER BY delayed_at LIMIT 1`, [new Date(from)]);
const UNFULFILLED = `
  SELECT coalesce(o.released_at, o.accepted_at) + interval '15 minutes' AS t, o.order_no AS what
    FROM orders o LEFT JOIN outbox b ON b.order_no = o.order_no
   WHERE o.state NOT IN ('HELD', 'CLOSED_DUPLICATE')
     AND coalesce(o.fulfilled_at, b.done_at, 'infinity'::timestamptz) > coalesce(o.released_at, o.accepted_at) + interval '15 minutes'
     AND coalesce(o.released_at, o.accepted_at) + interval '15 minutes' >= $1
   ORDER BY 1 LIMIT 1`;
const possible: TimedEvent[] = [];
for (const from of [0, outageStart]) {
  const d = await firstDelayed(from);
  if (d?.t) possible.push({ at: d.t.getTime(), what: `delayed_at ${d.what}` });
  const u = await q(UNFULFILLED, [new Date(from)]);
  if (u?.t) possible.push({ at: u.t.getTime(), what: `unfulfilled 15 min after acceptance/release ${u.what}` });
}
const ledgerPath = join(dir, 'ledger.jsonl');
const intakeErrors = (existsSync(ledgerPath) ? readLedger(ledgerPath) : [])
  .filter((e): e is LedgerAttempt => e.type === 'attempt' && ['unavailable', 'error', 'no-answer'].includes(e.answer.outcome))
  .map((e) => ({ at: e.answeredAtVirtual, what: `intake ${e.answer.outcome} (${e.ref})` }));
const firstIntake = (from: number) => intakeErrors.filter((e) => e.at >= from).sort((a, b) => a.at - b.at)[0];
for (const from of [0, outageStart]) {
  const e = firstIntake(from);
  if (e) possible.push(e);
}
const uniq = (xs: TimedEvent[]) => [...new Map(xs.map((x) => [`${x.at}|${x.what}`, x])).values()];

const stats = (await db.query<{ state: string; n: number }>(`SELECT state, count(*)::int AS n FROM orders GROUP BY state ORDER BY state`)).rows;
const counts = (await db.query(
  `SELECT count(*) FILTER (WHERE delayed_at IS NOT NULL)::int AS delayed, count(*) FILTER (WHERE held_of IS NOT NULL)::int AS held_ever,
          count(*) FILTER (WHERE released_at IS NOT NULL)::int AS released FROM orders`,
)).rows[0] as { delayed: number; held_ever: number; released: number };
await db.end();

// Intake latency during the outage (Step 2 open issue 3), from Prometheus, at the outage's end.
async function promScalarByRoute(expr: string, atVirtual: number): Promise<Record<string, number>> {
  try {
    const res = await fetch(`${promUrl}/api/v1/query?query=${encodeURIComponent(expr)}&time=${mapping.toReal(atVirtual) / 1000}`);
    const body = (await res.json()) as { data?: { result?: Array<{ metric: Record<string, string>; value: [number, string] }> } };
    return Object.fromEntries((body.data?.result ?? []).map((r) => [r.metric.route ?? 'all', Number(r.value[1])]));
  } catch {
    return {};
  }
}
const outageSeconds = Math.round((outageEnd - outageStart) / 1000);
const peakBeforeSeconds = Math.round((outageStart - Date.parse('2026-12-31T16:00:00+01:00')) / 1000);
const p99 = (window: number) =>
  `histogram_quantile(0.99, sum by (le, route) (increase(nk_http_request_duration_seconds_bucket{route=~"/orders|/chain-batches"}[${window}s])))`;
const intakeLatency = {
  p99DuringOutageS: await promScalarByRoute(p99(outageSeconds), outageEnd),
  p99BeforeOutageS: await promScalarByRoute(p99(peakBeforeSeconds), outageStart),
  errors5xxDuringOutage: await promScalarByRoute(`sum(increase(nk_http_requests_total{code=~"5.."}[${outageSeconds}s]))`, outageEnd),
};

// Judge only inside the real-time window (the speed-1 segment that holds the outage): alert
// windows run in real time, so compressed segments are reported apart (ADR, test-only).
const rtSeg = config.schedule.segments.find((sg) => sg.speed === 1 && sg.virtualFrom <= outageStart && outageStart < sg.virtualTo);
const windowStart = rtSeg?.virtualFrom;
const verdict = judge({ outageStart, pages, seen, possible: uniq(possible), targetMs: 5 * 60_000, ...(windowStart !== undefined ? { windowStart } : {}) });
const report = {
  runId,
  schedule: config.schedule,
  runRealStart: iso(config.runRealStart),
  outage: { configuredStart: iso(config.warehouse.outageStart), start: iso(outageStart), end: iso(outageEnd), events: outageEvents.map((e) => ({ ...e, at: iso(e.at) })) },
  verdict: {
    pass: verdict.pass,
    pagedBeforeProblem: verdict.pagedBeforeProblem,
    targetMet: verdict.targetMet,
    firstPageAfterOutage: verdict.firstPageAfterOutage && { ...verdict.firstPageAfterOutage, at: iso(verdict.firstPageAfterOutage.at) },
    pageAfterOutageStartS: verdict.pageAfterOutageStartMs === null ? null : verdict.pageAfterOutageStartMs / 1000,
    firstSeenAfterOutage: verdict.firstSeenAfterOutage && { ...verdict.firstSeenAfterOutage, at: iso(verdict.firstSeenAfterOutage.at) },
    firstPossibleAfterOutage: verdict.firstPossibleAfterOutage && { ...verdict.firstPossibleAfterOutage, at: iso(verdict.firstPossibleAfterOutage.at) },
    pageLeadS: verdict.pageLeadMs === null ? null : verdict.pageLeadMs / 1000,
    falsePages: verdict.falsePages.map((p) => ({ ...p, at: iso(p.at) })),
    problemsBeforeOutage: verdict.problemsBeforeOutage.map((p) => ({ ...p, at: iso(p.at) })),
    unpagedProblemsBeforeOutage: verdict.unpagedProblemsBeforeOutage.map((p) => ({ ...p, at: iso(p.at) })),
    realTimeWindowStart: windowStart === undefined ? null : iso(windowStart),
    beforeWindowNotJudged: {
      pages: verdict.beforeWindow.pages.map((p) => ({ ...p, at: iso(p.at) })),
      problems: verdict.beforeWindow.problems.map((p) => ({ ...p, at: iso(p.at) })),
    },
  },
  firstSeenByKind: Object.fromEntries(
    ['intake-error', 'delayed-seen', 'unfulfilled-15m'].map((k) => {
      const p = problems.find((x) => x.kind === k);
      return [k, p ? { at: p.atVirtual, orderNo: p.orderNo ?? null, ref: p.ref ?? null } : null];
    }),
  ),
  problemsSeen: problems.length,
  orders: { byState: Object.fromEntries(stats.map((r) => [r.state, r.n])), ...counts },
  intakeLatency,
  alerts,
};
writeFileSync(`${out}.json`, `${JSON.stringify(report, null, 2)}\n`);

const rows = alerts.map((a) => `| ${local(at(a.receivedAtVirtual))} | ${a.severity.toUpperCase()} | ${a.status} | ${a.alertname} | ${local(a.startsAtVirtual ? at(a.startsAtVirtual) : null)} |`);
const md = `# Step 4 detection run: ${runId}

Generated by \`npm run run:detection\`. Times are virtual, Europe/Amsterdam, day 2 (31 Dec 2026).
${rtSeg ? `In ${local(rtSeg.virtualFrom)}–${Number.isFinite(rtSeg.virtualTo) ? local(rtSeg.virtualTo) : 'the end'} virtual time equals real time` : 'No part of the run around the outage is in real time'} (schedule \`${config.schedule.name}\`).

**Result: ${verdict.pass ? 'PASS' : 'FAIL'}.** ${verdict.pagedBeforeProblem ? 'On-call was paged before any user-visible problem' : 'On-call was NOT paged before the first user-visible problem'}; page ${
  verdict.pageAfterOutageStartMs === null ? 'missing' : `${(verdict.pageAfterOutageStartMs / 1000).toFixed(1)} s after the outage started`
} (target ≤ 300 s: ${verdict.targetMet ? 'met' : 'NOT met'}).

| | Virtual time | What |
|---|---|---|
| Outage starts (simulator journal) | ${local(outageStart)} | configured ${local(config.warehouse.outageStart)}, ${config.warehouse.outageMinutes} min |
| First PAGE (sink received) | ${local(verdict.firstPageAfterOutage?.at)} | ${verdict.firstPageAfterOutage?.what ?? '—'} |
| (b) First problem a user *could* see (DB, ledger) | ${local(verdict.firstPossibleAfterOutage?.at)} | ${verdict.firstPossibleAfterOutage?.what ?? '—'} |
| (a) First problem a user *did* see (load generator) | ${local(verdict.firstSeenAfterOutage?.at)} | ${verdict.firstSeenAfterOutage?.what ?? '—'} |
| Page lead over the earlier of (a) and (b) | ${verdict.pageLeadMs === null ? '—' : `${(verdict.pageLeadMs / 1000).toFixed(1)} s`} | |
| Outage ends | ${local(outageEnd)} | |

- PAGEs before the outage (false pages): ${verdict.falsePages.length ? verdict.falsePages.map((p) => `${local(p.at)} ${p.what}`).join('; ') : 'none'}.
- User-visible problems before the outage: ${verdict.problemsBeforeOutage.length ? verdict.problemsBeforeOutage.map((p) => `${local(p.at)} ${p.what}`).join('; ') : 'none'}.
- Judged from ${windowStart === undefined ? 'the whole run' : `the real-time window (${local(windowStart)})`}. Before it (compressed segments, not judged, alert windows run in real time): ${verdict.beforeWindow.pages.length} PAGE(s)${verdict.beforeWindow.pages.length ? ` (${verdict.beforeWindow.pages.map((p) => `${iso(p.at)} ${p.what}`).join('; ')})` : ''}, ${verdict.beforeWindow.problems.length} user-visible problem(s)${verdict.beforeWindow.problems.length ? ` (first ${iso(verdict.beforeWindow.problems[0]!.at)} ${verdict.beforeWindow.problems[0]!.what})` : ''}.
- First of each kind the load generator's users saw: ${Object.entries(report.firstSeenByKind).map(([k, v]) => `${k} ${v ? local(at(v.at)) : 'none'}`).join(', ')} (${problems.length} problem sightings in all).
- Orders: ${JSON.stringify(report.orders.byState)}; ever DELAYED ${counts.delayed}, ever HELD ${counts.held_ever}, released ${counts.released}.
- Intake p99 (s) by route, 16:00 to the outage: ${JSON.stringify(intakeLatency.p99BeforeOutageS)}; during the outage: ${JSON.stringify(intakeLatency.p99DuringOutageS)}; 5xx during the outage: ${JSON.stringify(intakeLatency.errors5xxDuringOutage)}.

## Every alert notification
| Received (virtual) | Severity | Status | Alert | Prometheus startsAt (virtual) |
|---|---|---|---|---|
${rows.join('\n')}
`;
writeFileSync(`${out}.md`, md);
console.log(md.split('\n').slice(0, 16).join('\n'));
process.exit(verdict.pass ? 0 : 1);
