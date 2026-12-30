// Measures what one stack used, for the ADR and COST.md (Step 6). Read-only.
//   tsx tools/cost/measure.ts orders --prefix <compose project> --db-url <url> --out <file>
//       orders, lines, bytes per table, outbox rows, warehouse calls, log bytes per container
//   tsx tools/cost/measure.ts usage --prefix <p> --prom-url <url> --from <real ISO> --to <real ISO>
//       [--load <load.jsonl>] [--before <f> --after <f>] --out <file>
//       CPU, memory, series and samples in a real-time window
//   tsx tools/cost/measure.ts snapshot --prefix <p> --prom-url <url> --out <file>
//       cumulative counters now; two of them bracket an idle period
// Service CPU is the Node process itself (prom-client). Container CPU also contains the local
// health checks (a new Node process every 2 s), which AWS does not run that way.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { realNow } from '../../src/clock/index.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function need(name: string): string {
  const v = arg(name);
  if (!v) throw new Error(`measure: --${name} is required`);
  return v;
}
const SERVICES = ['intake-1', 'worker-1', 'worker-2', 'postgres-1'];

function run(cmd: string, args: string[]): { stdout: Buffer; stderr: Buffer } {
  const r = spawnSync(cmd, args, { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r;
}

async function orders(prefix: string, dbUrl: string) {
  const db = new pg.Client({ connectionString: dbUrl });
  await db.connect();
  const one = async (sql: string) => (await db.query(sql)).rows[0] as Record<string, number>;
  const rows = async (sql: string) => (await db.query(sql)).rows as Array<Record<string, string | number>>;
  const total = await one(`SELECT count(*)::int AS orders, sum(line_count)::int AS lines,
    count(*) FILTER (WHERE state IN ('RECEIVED','SUBMITTING','RETRY_WAIT','HELD'))::int AS open FROM orders`);
  const outbox = await one(`SELECT count(*)::int AS rows, sum(attempts)::int AS calls FROM outbox`);
  const tables: Record<string, { rows: number; bytes: number; indexBytes: number }> = {};
  for (const t of ['orders', 'order_lines', 'outbox', 'idempotency_keys']) {
    const r = await one(`SELECT (SELECT count(*) FROM ${t})::int AS rows, pg_total_relation_size('${t}')::float8 AS bytes, pg_indexes_size('${t}')::float8 AS "indexBytes"`);
    tables[t] = r as never;
  }
  const keys = await rows(`SELECT scope, count(*)::int AS n FROM idempotency_keys GROUP BY 1 ORDER BY 1`);
  const bySource = await rows(`SELECT source, count(*)::int AS orders, avg(line_count)::float8 AS "linesPerOrder" FROM orders GROUP BY 1 ORDER BY 1`);
  await db.end();
  const logs: Record<string, { lines: number; bytes: number }> = {};
  for (const s of SERVICES) {
    const { stdout, stderr } = run('docker', ['logs', `${prefix}-${s}`]);
    const lines = (b: Buffer) => b.reduce((n, x) => n + (x === 10 ? 1 : 0), 0);
    logs[s] = { lines: lines(stdout) + lines(stderr), bytes: stdout.length + stderr.length };
  }
  return { ...total, outbox, tables, keys, bySource, logs };
}

type Sample = { metric: Record<string, string>; value: [number, string] };
async function prom(url: string, query: string, at: string): Promise<Sample[]> {
  const res = await fetch(`${url}/api/v1/query?${new URLSearchParams({ query, time: at })}`);
  const body = (await res.json()) as { status: string; data: { result: Sample[] } };
  if (body.status !== 'success') throw new Error(`prometheus: ${query}`);
  return body.data.result;
}
const byInstance = (s: Sample[]) => Object.fromEntries(s.map((x) => [`${x.metric.job}@${x.metric.instance}`, Number(x.value[1])]));

async function usage(prefix: string, promUrl: string, from: string, to: string) {
  const seconds = (Date.parse(to) - Date.parse(from)) / 1000;
  const w = `${Math.round(seconds)}s`;
  const cpu = byInstance(await prom(promUrl, `increase(nk_process_cpu_seconds_total[${w}])`, to));
  const memory = byInstance(await prom(promUrl, `max_over_time(nk_process_resident_memory_bytes[${w}])`, to));
  const series = byInstance(await prom(promUrl, `avg_over_time(scrape_samples_scraped[${w}])`, to));
  const out: Record<string, unknown> = { from, to, seconds, processCpuSeconds: cpu, processMaxRssBytes: memory, seriesPerScrape: series };
  const load = arg('load');
  if (load) {
    const samples = readFileSync(load, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { atReal: string; cpu: Record<string, string> });
    const inWindow = samples.filter((s) => s.atReal >= from.slice(0, 19) && s.atReal < to.slice(0, 19));
    out.containerCpuPercent = Object.fromEntries(SERVICES.map((s) => {
      const xs = inWindow.map((x) => x.cpu[`${prefix}-${s}`]).filter((x) => x !== undefined).map((x) => Number(x.replace('%', '')));
      return [s, { samples: xs.length, mean: xs.reduce((a, b) => a + b, 0) / xs.length, max: Math.max(...xs) }];
    }));
  }
  if (arg('before') && arg('after')) {
    const [a, b] = [need('before'), need('after')].map((f) => JSON.parse(readFileSync(f, 'utf8')) as Awaited<ReturnType<typeof snapshot>>) as [Snap, Snap];
    out.containerCpuSeconds = Object.fromEntries(SERVICES.map((s) => [s, b.containers[s]!.cpuSeconds - a.containers[s]!.cpuSeconds]));
    out.containerMemoryBytes = Object.fromEntries(SERVICES.map((s) => [s, b.containers[s]!.memoryBytes]));
    out.logBytes = Object.fromEntries(SERVICES.map((s) => [s, b.containers[s]!.logBytes - a.containers[s]!.logBytes]));
    out.ruleQuerySamples = b.promQuerySamples - a.promQuerySamples;
    out.snapshotSeconds = (Date.parse(b.at) - Date.parse(a.at)) / 1000;
    out.loadAverage = [a.load1, b.load1];
  }
  return out;
}

type Snap = Awaited<ReturnType<typeof snapshot>>;
async function snapshot(prefix: string, promUrl: string) {
  const containers = Object.fromEntries(SERVICES.map((s) => {
    const cg = run('docker', ['exec', `${prefix}-${s}`, 'sh', '-c', 'head -1 /sys/fs/cgroup/cpu.stat; cat /sys/fs/cgroup/memory.current']).stdout.toString().split(/\s+/);
    const { stdout, stderr } = run('docker', ['logs', `${prefix}-${s}`]);
    return [s, { cpuSeconds: Number(cg[1]) / 1e6, memoryBytes: Number(cg[2]), logBytes: stdout.length + stderr.length }];
  }));
  const text = await (await fetch(`${promUrl}/metrics`)).text();
  const m = /^prometheus_engine_query_samples_total (\S+)$/m.exec(text);
  if (!m) throw new Error('prometheus_engine_query_samples_total not found');
  return {
    at: new Date(realNow()).toISOString(), containers, promQuerySamples: Number(m[1]),
    load1: Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]),
  };
}

const mode = process.argv[2];
const prefix = need('prefix');
const result =
  mode === 'orders' ? await orders(prefix, need('db-url'))
  : mode === 'usage' ? await usage(prefix, need('prom-url'), need('from'), need('to'))
  : mode === 'snapshot' ? await snapshot(prefix, need('prom-url'))
  : undefined;
if (!result) throw new Error('measure: first argument must be orders, usage or snapshot');
writeFileSync(need('out'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 1));
