// Reconciler CLI. Exit 0 = every logical order OK; 1 = at least one NOT OK; 2 = bad input.
//   npm run reconcile -- --ledger <ledger.jsonl>
//       (--db-url <postgres url> | --db-file <orders.json>)
//       (--sim-url <http://...> | --sim-file <dump.json>)
//       [--out <report.json>] [--intake-only]
// --intake-only (Step 2, no relay): judges intake alone; the warehouse is optional.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { readLedger } from '../loadgen/ledger.ts';
import { reconcile, type Report } from './core.ts';
import { readDbFile, readDbPostgres } from './read-db.ts';
import { readSimFile, readSimUrl } from './read-sim.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export function formatReport(report: Report, inputs: Record<string, string>): string {
  const lines: string[] = [];
  lines.push('RECONCILIATION REPORT');
  for (const [k, v] of Object.entries(inputs)) lines.push(`  ${k}: ${v}`);
  lines.push(`  logical orders: ${report.logicalOrders}`);
  lines.push(
    `  totals (for information only, never used to judge): intended deliveries ${report.totals.intendedDeliveries}, ` +
      `warehouse records ${report.totals.warehouseRecords}, database orders ${report.totals.dbOrders}`,
  );
  lines.push('  verdicts: ' + Object.entries(report.verdictCounts).map(([k, v]) => `${k} ${v}`).join(', '));
  if (report.notOk.length) {
    lines.push('', 'NOT OK (by identifier):');
    for (const j of report.notOk) {
      lines.push(
        `  ${j.verdict.padEnd(10)} ref=${j.ref} source=${j.source} intent=${j.intent} key=${j.clientKey ?? '-'} ` +
          `orderNos=[${j.orderNos.join(',')}] states=[${j.dbStates.join(',')}] records=${j.warehouseRecords}: ${j.reason}`,
      );
    }
  }
  if (report.findings.length) {
    lines.push('', 'FINDINGS (orders no logical order explains):');
    for (const f of report.findings) lines.push(`  ${f.verdict.padEnd(10)} ${f.kind} orderNo=${f.orderNo}: ${f.reason}`);
  }
  lines.push('', report.ok ? 'RESULT: OK, every logical order reconciled' : 'RESULT: NOT OK');
  return lines.join('\n');
}

async function main(): Promise<number> {
  const ledgerPath = arg('ledger');
  const dbUrl = arg('db-url');
  const dbFile = arg('db-file');
  const simUrl = arg('sim-url');
  const simFile = arg('sim-file');
  const intakeOnly = process.argv.includes('--intake-only');
  if (!ledgerPath || !(dbUrl || dbFile) || !(simUrl || simFile || intakeOnly)) {
    console.error('usage: reconcile --ledger <file> (--db-url <url> | --db-file <file>) (--sim-url <url> | --sim-file <file>) [--out <file>] [--intake-only]');
    return 2;
  }
  const ledger = readLedger(ledgerPath);
  const db = dbUrl ? await readDbPostgres(dbUrl) : readDbFile(dbFile!);
  const sim = simUrl ? await readSimUrl(simUrl) : simFile ? readSimFile(simFile) : { orders: [] };
  const report = reconcile(ledger, db, sim.orders, { intakeOnly });

  const inputs = {
    mode: intakeOnly ? 'intake-only (no relay: accepted orders are not expected to be fulfilled)' : 'full',
    ledger: ledgerPath,
    database: dbUrl ? 'postgres' : dbFile!,
    warehouse: simUrl ?? simFile ?? 'not read',
  };
  console.log(formatReport(report, inputs));
  const out = arg('out');
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify({ inputs, ...report }, null, 2));
    console.log(`report written to ${out}`);
  }
  return report.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`reconcile: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  },
);
