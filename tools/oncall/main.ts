// Scripted on-call process (automated runs; RUNBOOK.md "Warehouse outage").
//   RUN_SCHEDULE=... RUN_REAL_START=... RUN_ID=<id> npm run oncall
// Reads runs/<RUN_ID>/alerts.jsonl, looks the warehouse up through the ops commands and writes
// each step to runs/<RUN_ID>/oncall.jsonl with real and virtual time.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clock, realNow } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { countDelayed, lookup, oldestOpenOrder, replayDelayed } from '../ops/commands.ts';
import { OnCall, type PageLine } from './actor.ts';

const config = loadConfig(process.env, realNow);
const runId = process.env.RUN_ID ?? 'dev';
const dir = join(config.runDir, runId);
mkdirSync(dir, { recursive: true });
const alertsPath = join(dir, 'alerts.jsonl');
const outPath = join(dir, 'oncall.jsonl');
const c = clock();
const pool = createPool(config.databaseUrl, 2, { error: (o, m) => console.error(m, o) });

function pages(): PageLine[] {
  if (!existsSync(alertsPath)) return [];
  return readFileSync(alertsPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as PageLine];
      } catch {
        return []; // a line being written right now
      }
    });
}

const actor = new OnCall({
  now: () => c.now(),
  pages,
  oldestOpenOrder: () => oldestOpenOrder(pool),
  lookup: async (orderNo) => (await lookup(config.warehouseUrl, orderNo, c, config.relay.lookupTimeoutMs)).status,
  replay: () => replayDelayed(pool, c.now()),
  countDelayed: () => countDelayed(pool),
  log: (event, fields) => {
    const line = { event, atVirtual: c.nowDate().toISOString(), atReal: new Date(realNow()).toISOString(), ...fields };
    appendFileSync(outPath, `${JSON.stringify(line)}\n`);
    console.log(JSON.stringify(line));
  },
});

console.log(`oncall ${runId}: looks every ${config.onCall.pollIntervalMs / 1000} s virtual; alerts ${alertsPath}`);
const stop = c.every(config.onCall.pollIntervalMs, async () => {
  try {
    await actor.tick();
  } catch (err) {
    console.error(`oncall: ${(err as Error).message}`);
  }
});
const quit = () => {
  stop();
  void pool.end().finally(() => process.exit(0));
};
process.on('SIGTERM', quit);
process.on('SIGINT', quit);
