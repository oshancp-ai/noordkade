// Intake service entry point: migrate, start the key purge, listen.
import { clock, realNow } from '../clock/index.ts';
import { loadConfig } from '../config/index.ts';
import { migrate } from '../db/migrate.ts';
import { createPool } from '../db/pool.ts';
import { makeLogger } from '../logging.ts';
import { newRegistry } from '../metrics/registry.ts';
import { buildIntake } from './app.ts';
import { startKeyPurge } from './purge.ts';

const config = loadConfig(process.env, realNow);
const c = clock();
const log = makeLogger({ service: 'intake', level: config.logLevel, clock: c });

const applied = await migrate(config.databaseUrl);
log.info({ applied }, applied.length ? 'migrations applied' : 'schema up to date');

const pool = createPool(config.databaseUrl, config.dbPoolSize, log);
const app = buildIntake({ config, pool, clock: c, logger: log, registry: newRegistry(true) });
const stopPurge = startKeyPurge(pool, c, config.intake.keyPurgeIntervalMs, log);

await app.listen({ host: '0.0.0.0', port: config.intake.port });
log.info({ port: config.intake.port, schedule: config.schedule.name, virtualNow: c.nowDate().toISOString() }, 'intake listening');

const shutdown = async (signal: string) => {
  log.info({ signal }, 'shutting down');
  stopPurge();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
