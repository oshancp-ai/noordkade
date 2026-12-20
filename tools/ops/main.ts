// Runbook CLI (docs/RUNBOOK.md, Step 5). Uses the shared clock (RUN_SCHEDULE / RUN_REAL_START).
//   npm run ops -- delayed list              DELAYED orders, oldest first
//   npm run ops -- delayed replay            make every DELAYED order due now (the relay sends them)
//   npm run ops -- held list [rep|portal|chain]
//   npm run ops -- held release <orderNo>    customer service: send it after all
//   npm run ops -- held close <orderNo>      customer service: a repeat; close as duplicate
//   npm run ops -- lookup <orderNo>          one warehouse lookup (diagnostics only)
import { clock, realNow } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { decide, listDelayed, listHeld, lookup, replayDelayed } from './commands.ts';

const config = loadConfig(process.env, realNow);
const [area, action, arg] = process.argv.slice(2);
const c = clock();

async function main(): Promise<number> {
  if (area === 'delayed' && (action === 'list' || action === 'replay')) {
    const pool = createPool(config.databaseUrl, 2);
    try {
      if (action === 'list') {
        const rows = await listDelayed(pool, c.now());
        console.table(rows);
        console.log(`${rows.length} DELAYED order(s) at virtual ${c.nowDate().toISOString()}`);
      } else {
        const n = await replayDelayed(pool, c.now());
        console.log(`replay: ${n} DELAYED order(s) made due now; the relay sends them within its budget of ${config.relay.replicas * config.relay.concurrency} calls`);
      }
      return 0;
    } finally {
      await pool.end();
    }
  }
  if (area === 'held' && action === 'list') {
    console.log(JSON.stringify(await listHeld(config.intakeUrl, arg), null, 2));
    return 0;
  }
  if (area === 'held' && (action === 'release' || action === 'close') && arg) {
    const res = await decide(config.intakeUrl, arg, action);
    console.log(res.status, JSON.stringify(res.body, null, 2));
    return res.status === 200 ? 0 : 1;
  }
  if (area === 'lookup' && action) {
    const res = await lookup(config.warehouseUrl, action, c, config.relay.lookupTimeoutMs);
    console.log(res.status, JSON.stringify(res.body));
    return res.status === 200 || res.status === 404 ? 0 : 1;
  }
  console.error('usage: ops (delayed list|replay) | (held list [source] | held release|close <orderNo>) | (lookup <orderNo>)');
  return 2;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`ops: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  },
);
