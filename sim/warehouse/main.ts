// Entry point: `npm run sim` (or the warehouse-sim container).
import { loadConfig } from '../../src/config/index.ts';
import { clock, realNow } from '../../src/clock/index.ts';
import { childRng } from '../random.ts';
import { Catalogue } from './catalogue.ts';
import { buildWarehouse } from './server.ts';
import { WarehouseState } from './state.ts';

const config = loadConfig(process.env, realNow);
const cfg = config.warehouse;
const state = new WarehouseState(cfg.journalPath);
const catalogue = new Catalogue(config.seed, cfg.catalogueSize, cfg.discontinuedShare);
const warehouse = buildWarehouse({
  config: cfg,
  clock: clock(),
  state,
  catalogue,
  rng: childRng(config.seed, 'warehouse-faults'),
  logger: { level: process.env.LOG_LEVEL ?? 'info' },
});

await warehouse.app.listen({ host: '0.0.0.0', port: cfg.port });
warehouse.app.log.info(
  {
    schedule: config.schedule.name,
    virtualNow: new Date(clock().now()).toISOString(),
    outageStart: new Date(cfg.outageStart).toISOString(),
    outageMinutes: cfg.outageMinutes,
    timeoutRecordedShare: cfg.timeoutRecordedShare,
  },
  'warehouse simulator ready',
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    warehouse.stopWatchers();
    void warehouse.app.close().then(() => process.exit(0));
  });
}
