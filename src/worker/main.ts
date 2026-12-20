// Relay replica entry point: WORKER_CONCURRENCY slots plus the DELAYED sweep.
import { createServer } from 'node:http';
import { pino } from 'pino';
import { clock, realNow } from '../clock/index.ts';
import { loadConfig } from '../config/index.ts';
import { migrate } from '../db/migrate.ts';
import { createPool } from '../db/pool.ts';
import { startDelayedSweep } from './delayed.ts';
import { Relay } from './relay.ts';

const config = loadConfig(process.env, realNow);
const log = pino({ base: { service: 'worker', workerId: config.relay.workerId }, level: config.logLevel });
const c = clock();

await migrate(config.databaseUrl); // no-op when intake already migrated (advisory lock)
const pool = createPool(config.databaseUrl, config.relay.concurrency + 4, log);
const relay = new Relay({ pool, clock: c, cfg: config.relay, warehouseUrl: config.warehouseUrl, log, listenUrl: config.databaseUrl });
await relay.start();
const stopSweep = startDelayedSweep(pool, c, config.relay.delayedSweepIntervalMs, config.delayedAfterMs, log);
const health = createServer((req, res) => {
  if (req.url !== '/health') {
    res.writeHead(404).end();
    return;
  }
  pool.query('SELECT 1').then(
    () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', workerId: config.relay.workerId, circuit: relay.circuit.state(c.now()) })),
    () => res.writeHead(503).end(),
  );
});
health.listen(config.relay.healthPort);
log.info(
  { concurrency: config.relay.concurrency, warehouseUrl: config.warehouseUrl, schedule: config.schedule.name, virtualNow: c.nowDate().toISOString() },
  'relay started',
);

const shutdown = async (signal: string) => {
  log.info({ signal }, 'relay stopping (open leases expire and are reclaimed)');
  stopSweep();
  health.close();
  await relay.stop();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
