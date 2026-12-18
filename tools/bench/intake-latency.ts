// Intake latency against a running intake (real time, wall-clock measurements).
//   npm run bench:intake -- [--url http://localhost:8080] [--batches 30] [--singles 300]
//                           [--concurrency 4] [--label normal] [--out docs/evidence/x.json]
//                           [--warehouse-pressure http://localhost:8090]
// --warehouse-pressure starts a simulator outage and keeps its 20 slots busy with hanging calls
// for the whole bench, to show intake does not depend on the warehouse.
import { writeFileSync } from 'node:fs';
import { realNow } from '../../src/clock/index.ts';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const url = arg('url', 'http://localhost:8080');
const batches = Number(arg('batches', '30'));
const singles = Number(arg('singles', '300'));
const concurrency = Number(arg('concurrency', '4'));
const label = arg('label', 'normal');
const out = arg('out', '');
const pressureUrl = arg('warehouse-pressure', '');
const run = `B${realNow().toString(36)}`;

const line = (i: number) => ({ productCode: `NK-${String((i % 2000) + 1).padStart(5, '0')}`, quantity: (i % 7) + 1, unitPrice: `${(i % 50) + 1}.25`, promotionCode: null });
const lines = (n: number, offset: number) => Array.from({ length: n }, (_, i) => line(i + offset));

async function timed(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ ms: number; status: number; bytes: number }> {
  const payload = JSON.stringify(body);
  const t0 = realNow();
  const res = await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload });
  await res.arrayBuffer();
  return { ms: realNow() - t0, status: res.status, bytes: Buffer.byteLength(payload) };
}

function stats(samples: Array<{ ms: number; status: number; bytes: number }>) {
  const ms = samples.map((s) => s.ms).sort((a, b) => a - b);
  const q = (p: number) => ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)]!;
  const statuses: Record<string, number> = {};
  for (const s of samples) statuses[s.status] = (statuses[s.status] ?? 0) + 1;
  return { n: ms.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: ms.at(-1)!, statuses, maxBytes: Math.max(...samples.map((s) => s.bytes)) };
}

async function pool<T>(n: number, width: number, task: (i: number) => Promise<T>): Promise<T[]> {
  const results: T[] = new Array(n);
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < n) {
      const i = next++;
      results[i] = await task(i);
    }
  }));
  return results;
}

// Warehouse pressure: outage on, and 20 calls kept hanging (each re-sent when it ends).
let pressing = false;
const pressure: Promise<void>[] = [];
if (pressureUrl) {
  await fetch(`${pressureUrl}/admin/outage/start`, { method: 'POST' });
  pressing = true;
  for (let s = 0; s < 20; s++) {
    pressure.push((async () => {
      let k = 0;
      while (pressing) {
        await fetch(`${pressureUrl}/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ orderNo: `${run}-HANG-${s}-${k++}`, retailerId: 'R-HANG', lines: lines(1, s) }),
          signal: AbortSignal.timeout(20_000),
        }).then((r) => r.arrayBuffer(), () => undefined);
      }
    })());
  }
  const lookup = await fetch(`${pressureUrl}/orders/none`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.status, () => 'no answer (outage)');
  console.log(`warehouse pressure on: outage started, 20 hanging calls; lookup -> ${lookup}`);
}

// Warm-up (connection, JIT, plan cache).
await pool(20, 4, (i) => timed('/orders', { source: 'portal', retailerId: `${run}-W${i}`, lines: lines(5, i) }));

const single = await pool(singles, concurrency, (i) =>
  i % 2
    ? timed('/orders', { source: 'portal', retailerId: `${run}-P${i}`, lines: lines(1 + (i % 20), i) }, { 'x-client-ref': `${run}-S${i}` })
    : timed('/orders', { source: 'rep', retailerId: `${run}-R${i}`, repId: 'REP-BENCH', tabletOrderId: `${run}-T${i}`, lines: lines(1 + (i % 20), i) }, { 'x-client-ref': `${run}-S${i}` }),
);
const batch = (b: number, size: number, nLines: (i: number) => number) => ({
  chainId: 'CH-BENCH',
  orders: Array.from({ length: size }, (_, i) => ({ retailerId: `${run}-C${b}-${i}`, poNumber: `${run}-PO-${b}-${i}`, clientRef: `${run}-B${b}-${i}`, lines: lines(nLines(i), i) })),
});
const normalBatches = await pool(batches, 1, (b) => timed('/chain-batches', batch(b, 50, (i) => 1 + (i % 15))));
const largest = await pool(batches, 1, (b) => timed('/chain-batches', batch(1000 + b, 50, () => 500)));
// A chain resend of an already-committed batch (stored outcomes): what manual resends cost.
const resends = await pool(batches, 1, (b) => timed('/chain-batches', batch(b, 50, (i) => 1 + (i % 15))));

pressing = false;
if (pressureUrl) {
  await fetch(`${pressureUrl}/admin/outage/stop`, { method: 'POST' });
  console.log('warehouse pressure off (outage stopped; hanging calls end at their timeout)');
}

const report = {
  label,
  url,
  measuredAtReal: new Date(realNow()).toISOString(),
  concurrencySingles: concurrency,
  single: stats(single),
  batch50Small: stats(normalBatches),
  batch50x500: stats(largest),
  batch50Resend: stats(resends),
};
console.log(JSON.stringify(report, null, 2));
if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
process.exit(0);
