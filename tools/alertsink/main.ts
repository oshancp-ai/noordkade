// Alert sink process: RUN_ID=<id> npm run alertsink (in Compose: the alertsink service).
// Appends every Alertmanager notification to runs/<RUN_ID>/alerts.jsonl.
import { join } from 'node:path';
import { clock, realNow } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';
import { startAlertSink } from './sink.ts';

const config = loadConfig(process.env, realNow);
const runId = process.env.RUN_ID ?? 'dev';
const file = join(config.runDir, runId, 'alerts.jsonl');
startAlertSink({
  port: config.alertSinkPort,
  file,
  clock: clock(),
  log: (l) => console.log(`${l.receivedAtVirtual} ${l.severity.toUpperCase()} ${l.status} ${l.alertname}: ${l.summary ?? ''}`),
});
console.log(`alert sink on :${config.alertSinkPort}, writing ${file}`);
