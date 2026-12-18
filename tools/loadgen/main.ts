// Load generator CLI.
//   npm run loadgen -- --plan-only          print the plan summary (volumes, mix, faults) and exit
//   RUN_SCHEDULE=certification RUN_REAL_START=<ISO> RUN_ID=<id> npm run loadgen
// Writes runs/<RUN_ID>/plan-summary.json and runs/<RUN_ID>/ledger.jsonl.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/index.ts';
import { clock, realNow } from '../../src/clock/index.ts';
import { Catalogue } from '../../sim/warehouse/catalogue.ts';
import { LedgerWriter } from './ledger.ts';
import { buildPlan, summarisePlan } from './plan.ts';
import { runPlan } from './runner.ts';
import { HttpTransport } from './transport.ts';

const config = loadConfig(process.env, realNow);
const runId = process.env.RUN_ID ?? 'dev';
const dir = join(config.runDir, runId);
mkdirSync(dir, { recursive: true });

const catalogue = new Catalogue(config.seed, config.warehouse.catalogueSize, config.warehouse.discontinuedShare);
const plan = buildPlan({ load: config.load, seed: config.seed, catalogue });
const summary = summarisePlan(plan);
writeFileSync(join(dir, 'plan-summary.json'), JSON.stringify(summary, null, 2));

if (process.argv.includes('--plan-only')) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

const c = clock();
const firstAt = Math.min(...plan.orders.map((o) => o.createdAt));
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
  plan: summary,
});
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
  },
  plan,
);
ledger.event('run-finished', c.now());
console.log(`loadgen ${runId}: finished at virtual ${new Date(c.now()).toISOString()}`);
