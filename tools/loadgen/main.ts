// Load generator CLI.
//   npm run loadgen -- --plan-only          print the plan summary (volumes, mix, faults) and exit
//   RUN_SCHEDULE=certification RUN_REAL_START=<ISO> RUN_ID=<id> npm run loadgen
//   ... npm run loadgen -- --from <virtual ISO> --to <virtual ISO> [--stop-at <virtual ISO>]
//       sends only the orders that reach intake in [from, to) and ends the run at stop-at
//       (ledger event run-cut). Used for the intake-only run of Step 2.
// Writes runs/<RUN_ID>/plan-summary.json, runs/<RUN_ID>/ledger.jsonl and
// runs/<RUN_ID>/problems.jsonl (what users saw as a problem: intake error, DELAYED, unfulfilled at 15 min).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/index.ts';
import { clock, realNow } from '../../src/clock/index.ts';
import { Catalogue } from '../../sim/warehouse/catalogue.ts';
import { LedgerWriter } from './ledger.ts';
import { buildPlan, sliceByArrival, summarisePlan } from './plan.ts';
import { runPlan } from './runner.ts';
import { HttpTransport } from './transport.ts';

const config = loadConfig(process.env, realNow);
const runId = process.env.RUN_ID ?? 'dev';
const dir = join(config.runDir, runId);
mkdirSync(dir, { recursive: true });

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function virtualArg(name: string): number | undefined {
  const raw = arg(name);
  if (raw === undefined) return undefined;
  const t = Date.parse(raw);
  if (Number.isNaN(t) || !/[+-]\d{2}:\d{2}$|Z$/.test(raw)) {
    console.error(`loadgen: --${name} must be an ISO time with offset (got "${raw}")`);
    process.exit(2);
  }
  return t;
}
const from = virtualArg('from');
const to = virtualArg('to');
const stopAt = virtualArg('stop-at');
if ((from === undefined) !== (to === undefined)) {
  console.error('loadgen: give both --from and --to');
  process.exit(2);
}

const catalogue = new Catalogue(config.seed, config.warehouse.catalogueSize, config.warehouse.discontinuedShare);
const fullPlan = buildPlan({ load: config.load, seed: config.seed, catalogue });
const plan = from !== undefined && to !== undefined ? sliceByArrival(fullPlan, from, to) : fullPlan;
const summary = summarisePlan(plan);
writeFileSync(join(dir, 'plan-summary.json'), JSON.stringify(summary, null, 2));

if (process.argv.includes('--plan-only')) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

const c = clock();
const firstAt = from ?? Math.min(...plan.orders.map((o) => o.createdAt));
if (c.now() > firstAt) {
  console.error(`loadgen: virtual now ${new Date(c.now()).toISOString()} is past the first planned order ${new Date(firstAt).toISOString()}; check RUN_SCHEDULE / RUN_REAL_START`);
  process.exit(2);
}

const ledger = new LedgerWriter(join(dir, 'ledger.jsonl'));
const noted = new Set<string>();
ledger.event('run-started', c.now(), {
  runId,
  schedule: config.schedule.name,
  runRealStart: new Date(config.runRealStart).toISOString(),
  seed: config.seed,
  load: config.load,
  clients: config.clients,
  intakeUrl: config.intakeUrl,
  ...(from !== undefined ? { slice: { from: new Date(from).toISOString(), to: new Date(to!).toISOString() } } : {}),
  ...(stopAt !== undefined ? { stopAt: new Date(stopAt).toISOString() } : {}),
  plan: summary,
});
if (stopAt !== undefined) {
  void c.sleepUntil(stopAt).then(() => {
    ledger.event('run-cut', c.now(), { reason: '--stop-at reached; clients still waiting are not followed further' });
    console.log(`loadgen ${runId}: cut at virtual ${new Date(c.now()).toISOString()}`);
    process.exit(0);
  });
}
console.log(`loadgen ${runId}: ${summary.logicalOrders} logical orders, ${summary.chainBatches.count} chain batches; ledger ${join(dir, 'ledger.jsonl')}`);

await runPlan(
  {
    clock: c,
    transport: new HttpTransport(config.intakeUrl),
    ledger,
    clients: config.clients,
    load: config.load,
    seed: config.seed,
    notes: (name, detail) => {
      // First occurrence of each note is an event (e.g. the first DELAYED a user saw).
      if (noted.has(name)) return;
      noted.add(name);
      ledger.event(name, c.now(), detail);
    },
    problem: (kind, detail) => {
      // Every problem to problems.jsonl (Step 4 detection evidence); the first of any kind and
      // the first of each kind also as ledger events.
      appendFileSync(join(dir, 'problems.jsonl'), `${JSON.stringify({ atVirtual: new Date(c.now()).toISOString(), kind, ...detail })}\n`);
      for (const name of ['first-user-visible-problem', `first-problem-${kind}`]) {
        if (noted.has(name)) continue;
        noted.add(name);
        ledger.event(name, c.now(), { kind, ...detail });
      }
    },
  },
  plan,
);
ledger.event('run-finished', c.now());
console.log(`loadgen ${runId}: finished at virtual ${new Date(c.now()).toISOString()}`);
