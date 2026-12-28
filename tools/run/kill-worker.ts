// Scenario (c): kill a relay worker in the middle of warehouse calls, then start it again.
//   RUN_SCHEDULE=... RUN_REAL_START=... RUN_ID=<id> npm run run:kill-worker -- \
//     [--at <virtual ISO>] [--container noordkade-worker-1] [--down-ms 30000] [--max-wait-ms 600000]
// Waits for the virtual time, then until the container has warehouse calls in flight (its own
// /metrics), records the outbox rows it holds a lease on, sends SIGKILL, and starts the container
// again after --down-ms (virtual). Writes runs/<RUN_ID>/worker-kill.json; the run summary checks
// that every leased order was claimed again after its lease ran out and recorded once.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { clock, realNow } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1]! : fallback;
}

const config = loadConfig(process.env, realNow);
const runId = process.env.RUN_ID ?? 'dev';
const at = Date.parse(arg('at', '2026-12-31T16:20:00+01:00'));
const container = arg('container', 'noordkade-worker-1');
const downMs = Number(arg('down-ms', '30000'));
const maxWaitMs = Number(arg('max-wait-ms', '600000'));
const c = clock();
const stamp = () => ({ atVirtual: c.nowDate().toISOString(), atReal: new Date(realNow()).toISOString() });

/** GET a path of the worker's internal :8081 server from inside its container. */
function workerGet(path: string): string {
  return execFileSync('docker', ['exec', container, 'node', '-e', `fetch('http://localhost:8081${path}').then(r=>r.text()).then(t=>process.stdout.write(t))`], {
    encoding: 'utf8',
    timeout: 10_000,
  });
}

function inFlight(): number {
  const line = workerGet('/metrics').split('\n').find((l) => l.startsWith('nk_warehouse_in_flight '));
  return line ? Number(line.split(' ')[1]) : 0;
}

async function main(): Promise<void> {
  if (c.now() < at) {
    console.log(`kill-worker: waiting until ${new Date(at).toISOString()} (virtual)`);
    await c.sleepUntil(at);
  }
  const workerId = (JSON.parse(workerGet('/health')) as { workerId: string }).workerId;
  const deadline = c.now() + maxWaitMs;
  let n = inFlight();
  while (n === 0 && c.now() < deadline) {
    await c.sleep(500);
    n = inFlight();
  }
  if (n === 0) throw new Error(`no warehouse call in flight in ${container} for ${maxWaitMs} ms (virtual)`);

  const db = new pg.Client({ connectionString: config.databaseUrl });
  await db.connect();
  const leased = (await db.query<{ order_no: string; attempts: number; lease_until: Date }>(
    `SELECT order_no, attempts, lease_until FROM outbox WHERE lease_owner = $1 AND done_at IS NULL ORDER BY order_no`,
    [workerId],
  )).rows;
  execFileSync('docker', ['kill', '--signal', 'KILL', container], { timeout: 30_000 });
  const killed = stamp();
  console.log(`kill-worker: SIGKILL ${container} (${workerId}) with ${n} call(s) in flight and ${leased.length} leased order(s)`);
  await db.end();

  await c.sleep(downMs);
  execFileSync('docker', ['start', container], { timeout: 60_000 });
  const started = stamp();
  let newWorkerId: string | null = null;
  for (let i = 0; i < 60 && !newWorkerId; i++) {
    await c.sleep(1_000);
    try {
      newWorkerId = (JSON.parse(workerGet('/health')) as { workerId: string }).workerId;
    } catch {
      // still starting
    }
  }
  const report = {
    container,
    workerId,
    inFlightAtKill: n,
    killed,
    started,
    newWorkerId,
    leaseMs: config.relay.leaseMs,
    leased: leased.map((r) => ({ orderNo: r.order_no, attemptsAtKill: r.attempts, leaseUntil: r.lease_until.toISOString() })),
  };
  const dir = join(config.runDir, runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'worker-kill.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`kill-worker: started again as ${newWorkerId}; report ${join(dir, 'worker-kill.json')}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`kill-worker: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
