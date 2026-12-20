// Customer-service actor process (automated runs).
//   RUN_SCHEDULE=... RUN_REAL_START=... RUN_ID=<id> npm run csactor
// Reads runs/<RUN_ID>/ledger.jsonl and works intake's HELD list through the release/close
// endpoints, during customer-service hours only. Its decisions go to runs/<RUN_ID>/csactor.jsonl.
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { clock, realNow } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';
import { readLedger, type LedgerOrder } from '../loadgen/ledger.ts';
import { decideFor, isWorkingTime, type HeldOrder } from './actor.ts';

const config = loadConfig(process.env, realNow);
const runId = process.env.RUN_ID ?? 'dev';
const ledgerPath = join(config.runDir, runId, 'ledger.jsonl');
const outPath = join(config.runDir, runId, 'csactor.jsonl');
const c = clock();

function ledgerIndex(): Map<string, LedgerOrder> {
  if (!existsSync(ledgerPath)) return new Map();
  return new Map(readLedger(ledgerPath).filter((e): e is LedgerOrder => e.type === 'order').map((o) => [o.ref, o]));
}

async function tick(at: number): Promise<void> {
  if (!isWorkingTime(at, config.customerService)) return;
  const res = await fetch(`${config.intakeUrl}/cs/orders?state=HELD`);
  if (!res.ok) throw new Error(`HELD list: HTTP ${res.status}`);
  const held = ((await res.json()) as { orders: HeldOrder[] }).orders;
  if (!held.length) return;
  const ledger = ledgerIndex();
  for (const o of held) {
    const { decision, why } = decideFor(o, ledger);
    const r = await fetch(`${config.intakeUrl}/cs/orders/${encodeURIComponent(o.orderNo)}/${decision}`, { method: 'POST' });
    const line = { atVirtual: c.now(), atReal: realNow(), orderNo: o.orderNo, clientRef: o.clientRef ?? null, heldOf: o.heldOf ?? null, decision, why, status: r.status };
    appendFileSync(outPath, `${JSON.stringify(line)}\n`);
    console.log(JSON.stringify(line));
  }
}

console.log(`csactor ${runId}: ${config.customerService.startHour}:00-${config.customerService.endHour}:00 ${config.customerService.timezone}, every ${config.customerService.pollIntervalMs / 60_000} min virtual; ledger ${ledgerPath}`);
const stop = c.every(config.customerService.pollIntervalMs, async (at) => {
  try {
    await tick(at);
  } catch (err) {
    console.error(`csactor: ${(err as Error).message}`);
  }
});
process.on('SIGTERM', () => {
  stop();
  process.exit(0);
});
process.on('SIGINT', () => {
  stop();
  process.exit(0);
});
