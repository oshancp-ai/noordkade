// Wait on the shared clock until a virtual time, then print it (real and virtual) and exit.
//   RUN_SCHEDULE=... RUN_REAL_START=... npm run -s run:at -- <virtual ISO>
// Lets a run script act at a virtual moment (e.g. restart Postgres at 16:10) without real-time sums.
import { clock, realNow } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';

loadConfig(process.env, realNow); // validates RUN_SCHEDULE / RUN_REAL_START
const target = Date.parse(process.argv[2] ?? '');
if (!Number.isFinite(target)) {
  console.error('usage: run:at <virtual ISO time with offset>');
  process.exit(2);
}
const c = clock();
await c.sleepUntil(target);
console.log(JSON.stringify({ atVirtual: c.nowDate().toISOString(), atReal: new Date(realNow()).toISOString() }));
process.exit(0);
