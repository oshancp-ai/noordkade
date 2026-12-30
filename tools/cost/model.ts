// Cost model for docs/COST.md: measured use x looked-up prices = cost per month and per 1,000 orders.
//   npm run cost          rewrites the generated tables in docs/COST.md
// Pure arithmetic except for the file reading at the bottom. test/cost fails if COST.md is stale.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Price, PriceId } from './prices.ts';

type Usage = { seconds: number; processCpuSeconds: Record<string, number>; processMaxRssBytes: Record<string, number>; seriesPerScrape: Record<string, number> };
type Orders = {
  orders: number; lines: number; outbox: { rows: number; calls: number };
  tables: Record<string, { rows: number; bytes: number; indexBytes: number }>;
  logs: Record<string, { lines: number; bytes: number }>;
};
export interface Measurements {
  quarterEnd: Array<{ share: number; orders: Orders; peakHourOrders: number; peakHour: Usage & { containerCpuPercent: Record<string, { mean: number; max: number }> } }>;
  idle: Usage & { logBytes: Record<string, number>; ruleQuerySamples: number; snapshotSeconds: number; containerCpuSeconds: Record<string, number>; containerMemoryBytes: Record<string, number> };
  normal: Orders;
}

/** Everything that is a choice or an assumption, in one place. Shown in COST.md. */
export const CHOICES = {
  hoursPerMonth: 730, // 365 x 24 / 12
  normalOrdersPerDay: 2200, // brief
  quarterEndOrders: 7000, // brief, over two days
  onlineMonths: 13, // finance
  retentionMonths: 84, // 7 years
  quarterEndsOnline: 5, // at most 5 quarter ends fall in 13 months
  intake: { tasks: 1, vcpu: 1, gb: 2 }, // a full core: the largest batch is a CPU burst
  relay: { tasks: 2, vcpu: 0.25, gb: 0.5 },
  collector: { tasks: 1, vcpu: 0.25, gb: 0.5 }, // Prometheus in agent mode, sends to the managed service
  loadBalancerAddresses: 2, // one per zone
  minDbStorageGb: 20,
  dbMaxFill: 0.7, // provision so the steady state fills at most 70%
  scrapeSeconds: 5, // ALERT_SCRAPE_INTERVAL_S
  metricRetentionDays: 400,
  freeMetricSamples: 40e6,
  freeMetricStorageGb: 10,
  bytesPerMetricSample: 2, // Prometheus documentation: 1-2 bytes per sample
  dashboardUsers: 2, // on-call and standby
  logEventOverheadBytes: 26, // CloudWatch Logs
  logCompression: 0.15, // CloudWatch Logs, typical
  logRetentionDays: 30,
  bytesPerOrderLineOnTheWire: 82, // measured in Step 1 (largest batch)
  imageGb: 0.413, // local image size, uncompressed: an upper bound
  imageVersions: 2,
  secrets: 1,
};
export type Choices = typeof CHOICES;

export interface Line {
  item: string;
  usd: number; // per month, or per 1,000 orders for perOrder lines
  how: string;
  perOrder: boolean;
}
export interface Result {
  lines: Line[];
  fixedPerMonth: number;
  variablePer1000: number;
  daysPerMonth: number;
  ordersPerMonth: number;
  onlineOrders: number;
  bytesPerOrder: number;
  dbGb: number;
  dbProvisionedGb: number;
  normalPer1000: number;
  quarterEndPer1000: number;
  quarterEndMonthPer1000: number;
}

const GB = 1e9;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const n0 = (x: number) => Math.round(x).toLocaleString('en-US');
const f = (x: number, d = 2) => x.toFixed(d);

export function costs(m: Measurements, price: Record<PriceId, number>, c: Choices = CHOICES, o: { oneZone?: boolean; linesFactor?: number } = {}): Result {
  const days = c.hoursPerMonth / 24;
  const ordersPerMonth = c.normalOrdersPerDay * days;
  const extraPerQuarterEnd = c.quarterEndOrders - 2 * c.normalOrdersPerDay;
  const lf = o.linesFactor ?? 1;

  // Per order, from the quarter-end run with the most bytes per order.
  const tableBytes = (q: Orders) => sum(Object.entries(q.tables).map(([t, x]) => (t === 'order_lines' ? lf : 1) * x.bytes)) / q.orders;
  const dataBytes = (q: Orders) => sum(Object.entries(q.tables).filter(([t]) => t === 'orders' || t === 'order_lines')
    .map(([t, x]) => (t === 'order_lines' ? lf : 1) * (x.bytes - x.indexBytes))) / q.orders;
  const qe = m.quarterEnd.map((q) => q.orders);
  const bytesPerOrder = Math.max(...qe.map(tableBytes));
  const archiveBytesPerOrder = Math.max(...qe.map(dataBytes));
  const logBytesPerOrder = Math.max(...[...qe, m.normal].map((q) => {
    const own = Object.entries(q.logs).filter(([s]) => !s.startsWith('postgres'));
    return sum(own.map(([, l]) => l.bytes + c.logEventOverheadBytes * l.lines)) / q.orders;
  }));
  const wireBytesPerOrder = Math.max(...qe.map((q) => (q.lines * lf * c.bytesPerOrderLineOnTheWire * q.outbox.calls) / q.outbox.rows / q.orders));

  const onlineOrders = c.onlineMonths * ordersPerMonth + c.quarterEndsOnline * extraPerQuarterEnd;
  const dbGb = (onlineOrders * bytesPerOrder) / GB;
  const dbProvisionedGb = Math.max(c.minDbStorageGb, Math.ceil(dbGb / c.dbMaxFill));
  const archiveMonths = c.retentionMonths - c.onlineMonths;
  const archiveGb = (archiveMonths * (ordersPerMonth + (4 * extraPerQuarterEnd) / 12) * archiveBytesPerOrder) / GB;

  const series = Math.max(...m.quarterEnd.map((q) => {
    const by = Object.entries(q.peakHour.seriesPerScrape);
    const intake = Math.max(...by.filter(([k]) => k.startsWith('intake')).map(([, v]) => v));
    return c.intake.tasks * intake + c.relay.tasks * Math.max(...by.filter(([k]) => k.startsWith('worker')).map(([, v]) => v));
  }));
  const samples = (series / c.scrapeSeconds) * 3600 * c.hoursPerMonth;
  const metricGb = ((samples / days) * c.metricRetentionDays * c.bytesPerMetricSample) / GB;
  const querySamples = (m.idle.ruleQuerySamples / m.idle.snapshotSeconds) * 3600 * c.hoursPerMonth;
  const idleLogGb = ((sum(Object.entries(m.idle.logBytes).filter(([s]) => !s.startsWith('postgres')).map(([, b]) => b)) / m.idle.snapshotSeconds) * 3600 * c.hoursPerMonth) / GB;
  const logGbPrice = price.logIngestGb + price.logStorageGb * c.logCompression * (c.logRetentionDays / days);

  const task = (item: string, t: { tasks: number; vcpu: number; gb: number }): Line => ({
    item, perOrder: false,
    usd: t.tasks * (t.vcpu * price.fargateVcpuHour + t.gb * price.fargateGbHour) * c.hoursPerMonth,
    how: `${t.tasks} × (${t.vcpu} vCPU × $${price.fargateVcpuHour} + ${t.gb} GB × $${price.fargateGbHour}) × ${c.hoursPerMonth} h`,
  });
  const dbHour = o.oneZone ? price.rdsOneZoneHour : price.rdsTwoZonesHour;
  const dbStore = o.oneZone ? price.rdsStorageOneZone : price.rdsStorageTwoZones;
  const addresses = c.loadBalancerAddresses + c.intake.tasks + c.relay.tasks + c.collector.tasks;
  const fixed = (item: string, usd: number, how: string): Line => ({ item, usd, how, perOrder: false });
  const lines: Line[] = [
    task('Compute: intake (Fargate)', c.intake),
    task('Compute: relay (Fargate)', c.relay),
    fixed('Database: RDS db.t4g.small' + (o.oneZone ? ', one zone' : ', two zones'), dbHour * c.hoursPerMonth, `$${dbHour} × ${c.hoursPerMonth} h`),
    fixed('Database: storage', dbProvisionedGb * dbStore, `${dbProvisionedGb} GB × $${dbStore}`),
    fixed('Archive: S3 Glacier Deep Archive', archiveGb * price.archiveGb, `${f(archiveGb, 1)} GB × $${price.archiveGb}`),
    fixed('Metrics: samples', Math.max(0, samples - c.freeMetricSamples) * price.metricSample,
      `(${n0(series)} series ÷ ${c.scrapeSeconds} s × ${c.hoursPerMonth} h = ${f(samples / 1e6, 0)}M, minus ${c.freeMetricSamples / 1e6}M free) × $${f(price.metricSample * 1e7)} per 10M`),
    fixed('Metrics: storage, 400 days', Math.max(0, metricGb - c.freeMetricStorageGb) * price.metricStorageGb, `${f(metricGb, 1)} GB, ${c.freeMetricStorageGb} GB free, then $${price.metricStorageGb}`),
    fixed('Metrics: alert rule queries', querySamples * price.metricQuerySample, `${f(querySamples / 1e6, 0)}M samples × $${f(price.metricQuerySample * 1e9)} per billion`),
    task('Metrics: collector (Fargate)', c.collector),
    fixed('Dashboard: Managed Grafana', c.dashboardUsers * price.grafanaEditor, `${c.dashboardUsers} editors × $${price.grafanaEditor}`),
    fixed('Logs without orders', idleLogGb * logGbPrice, `${f(idleLogGb, 3)} GB × $${f(logGbPrice, 4)}`),
    fixed('Load balancer: hours', price.albHour * c.hoursPerMonth, `$${price.albHour} × ${c.hoursPerMonth} h`),
    fixed('Load balancer: capacity', price.albLcuHour * c.hoursPerMonth, `1 unit all month (upper bound) × $${price.albLcuHour} × ${c.hoursPerMonth} h`),
    fixed('Public IPv4 addresses', addresses * price.ipv4Hour * c.hoursPerMonth, `${addresses} × $${price.ipv4Hour} × ${c.hoursPerMonth} h`),
    fixed('Images and secret', c.imageGb * c.imageVersions * price.imageGb + c.secrets * price.secret, `${f(c.imageGb * c.imageVersions)} GB × $${price.imageGb} + ${c.secrets} × $${price.secret}`),
    { item: 'Logs per order', perOrder: true, usd: (1000 * logBytesPerOrder / GB) * logGbPrice, how: `${n0(logBytesPerOrder)} B × 1,000 = ${f(logBytesPerOrder / 1e6, 5)} GB × $${f(logGbPrice, 4)}` },
    { item: 'Warehouse calls: data out', perOrder: true, usd: (1000 * wireBytesPerOrder / GB) * price.transferOutGb, how: `${n0(wireBytesPerOrder)} B × 1,000 × $${price.transferOutGb} per GB` },
  ];
  const fixedPerMonth = sum(lines.filter((l) => !l.perOrder).map((l) => l.usd));
  const variablePer1000 = sum(lines.filter((l) => l.perOrder).map((l) => l.usd));
  const perDay = fixedPerMonth / days;
  const quarterEndMonthOrders = ordersPerMonth + extraPerQuarterEnd;
  return {
    lines, fixedPerMonth, variablePer1000, daysPerMonth: days, ordersPerMonth, onlineOrders, bytesPerOrder, dbGb, dbProvisionedGb,
    normalPer1000: perDay / (c.normalOrdersPerDay / 1000) + variablePer1000,
    quarterEndPer1000: (2 * perDay) / (c.quarterEndOrders / 1000) + variablePer1000,
    quarterEndMonthPer1000: fixedPerMonth / (quarterEndMonthOrders / 1000) + variablePer1000,
  };
}

const table = (head: string[], rows: string[][]) => [head, head.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n');
const usd = (x: number) => (x === 0 ? '$0' : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);

/** The generated blocks of COST.md, by marker name. */
export function render(m: Measurements, prices: Price[]): Record<string, string> {
  const p = Object.fromEntries(prices.map((x) => [x.id, x.usd])) as Record<PriceId, number>;
  const r = costs(m, p);
  const c = CHOICES;
  const perDay = r.fixedPerMonth / r.daysPerMonth;
  const base = 45; // about the measured lines per order; only labels the variants
  const measuredLines = m.quarterEnd[0]!.orders.lines / m.quarterEnd[0]!.orders.orders;
  const variant = (label: string, x: Result) => [label, usd(x.fixedPerMonth), usd(x.normalPer1000), usd(x.quarterEndPer1000)];
  const secondIntake = { ...c, intake: { ...c.intake, tasks: 2 } };
  const both = (pick: (q: Measurements['quarterEnd'][number]) => string) => m.quarterEnd.map(pick);
  const cpu = (q: Measurements['quarterEnd'][number], job: string) => sum(Object.entries(q.peakHour.processCpuSeconds).filter(([k]) => k.startsWith(job)).map(([, v]) => v));
  const idleCpu = (job: string) => sum(Object.entries(m.idle.processCpuSeconds).filter(([k]) => k.startsWith(job)).map(([, v]) => v)) * (3600 / m.idle.seconds);
  const rss = (q: Measurements['quarterEnd'][number], job: string) => Math.max(...Object.entries(q.peakHour.processMaxRssBytes).filter(([k]) => k.startsWith(job)).map(([, v]) => v));
  const per1000 = (q: Orders, bytes: number) => `${f((bytes / q.orders) * 1000 / 1e6)} MB`;
  const allTables = (q: Orders) => sum(Object.values(q.tables).map((t) => t.bytes));
  const appLogs = (q: Orders) => sum(Object.entries(q.logs).filter(([s]) => !s.startsWith('postgres')).map(([, l]) => l.bytes));
  const orderRow = (label: string, get: (q: Orders) => string) => [label, get(m.normal), ...both((q) => get(q.orders))];
  return {
    result: table(['', 'Per 1,000 orders', 'Arithmetic'], [
      ['**Normal volume** (2,200 a day)', `**${usd(r.normalPer1000)}**`, `${usd(perDay)} a day ÷ 2.2 + ${usd(r.variablePer1000)}`],
      ['**Quarter end** (7,000 in two days)', `**${usd(r.quarterEndPer1000)}**`, `2 × ${usd(perDay)} ÷ 7 + ${usd(r.variablePer1000)}`],
      ['The whole month with a quarter end', usd(r.quarterEndMonthPer1000), `${usd(r.fixedPerMonth)} ÷ ${f((r.ordersPerMonth + 2600) / 1000, 1)} + ${usd(r.variablePer1000)}`],
    ]),
    lines: table(['Line item', 'Cost', 'Arithmetic'], [
      ...r.lines.filter((l) => !l.perOrder).map((l) => [l.item, usd(l.usd), l.how]),
      ['**Fixed, per month**', `**${usd(r.fixedPerMonth)}**`, `÷ ${f(r.daysPerMonth)} days = ${usd(perDay)} a day`],
      ...r.lines.filter((l) => l.perOrder).map((l) => [`${l.item}, per 1,000`, usd(l.usd), l.how]),
      ['**Variable, per 1,000 orders**', `**${usd(r.variablePer1000)}**`, ''],
    ]),
    storage: [
      `- Orders a month: 2,200 × ${f(r.daysPerMonth)} = ${n0(r.ordersPerMonth)}.`,
      `- Orders online: 13 × ${n0(r.ordersPerMonth)} + 5 quarter ends × 2,600 extra = ${n0(r.onlineOrders)}.`,
      `- Database: ${n0(r.onlineOrders)} × ${n0(r.bytesPerOrder)} B = ${f(r.dbGb, 1)} GB. Provisioned: ${r.dbProvisionedGb} GB (at least 20 GB, at most 70% full).`,
    ].join('\n'),
    variants: table(['Variant', 'Fixed per month', 'Normal, per 1,000', 'Quarter end, per 1,000'], [
      variant('**As priced**', r),
      variant('Database in one zone', costs(m, p, c, { oneZone: true })),
      variant('A second intake task', costs(m, p, secondIntake)),
      variant(`Twice the lines per order (about ${2 * base})`, costs(m, p, c, { linesFactor: 2 })),
      variant('Every order 500 lines', costs(m, p, c, { linesFactor: 500 / measuredLines })),
    ]),
    usage: table(['Per 1,000 orders', 'Normal day', 'Quarter end, share 0', 'Quarter end, share 1'], [
      orderRow('Orders in the run; lines per order', (q) => `${n0(q.orders)}; ${f(q.lines / q.orders, 1)}`),
      orderRow('Outbox rows', (q) => n0((q.outbox.rows / q.orders) * 1000)),
      orderRow('Warehouse calls, retries included', (q) => n0((q.outbox.calls / q.orders) * 1000)),
      orderRow('Database, indexes included', (q) => per1000(q, allTables(q))),
      ...['order_lines', 'orders', 'idempotency_keys', 'outbox'].map((t) => orderRow(`– \`${t}\``, (q) => per1000(q, q.tables[t]!.bytes))),
      orderRow('Logs, intake and relay', (q) => per1000(q, appLogs(q))),
    ]),
    compute: table(['', 'Idle hour', 'Peak hour, share 0', 'Peak hour, share 1'], [
      ['CPU-seconds: intake', f(idleCpu('intake'), 1), ...both((q) => f(cpu(q, 'intake'), 1))],
      ['CPU-seconds: both relays', f(idleCpu('worker'), 1), ...both((q) => f(cpu(q, 'worker'), 1))],
      ['CPU-seconds per 1,000 orders, idle subtracted', '–', ...both((q) => f(((cpu(q, '') - idleCpu('')) / q.peakHourOrders) * 1000, 1))],
      ['Highest memory: intake; one relay', '–', ...both((q) => `${f(rss(q, 'intake') / 1e6, 0)} MB; ${f(rss(q, 'worker') / 1e6, 0)} MB`)],
      ['Postgres container CPU: mean; highest', `${f((m.idle.containerCpuSeconds['postgres-1']! / m.idle.snapshotSeconds) * 100, 1)}% of a core`,
        ...both((q) => `${f(q.peakHour.containerCpuPercent['postgres-1']!.mean, 1)}%; ${f(q.peakHour.containerCpuPercent['postgres-1']!.max, 0)}%`)],
    ]),
    prices: table(['Price', 'USD', 'Unit', 'Region', 'Published', 'Looked up', 'Source'],
      prices.map((x) => [x.what.replaceAll('|', '/'), Number(x.usd.toPrecision(6)).toFixed(12).replace(/0+$/, '').replace(/\.$/, ''), x.unit, x.region, x.published, x.lookedUp, `[${x.url.split('/')[6]}](${x.url})`])),
  };
}

export function fill(doc: string, blocks: Record<string, string>): string {
  let out = doc;
  for (const [name, text] of Object.entries(blocks)) {
    const re = new RegExp(`(<!-- cost:${name} -->\\n)[\\s\\S]*?(<!-- /cost:${name} -->)`);
    if (!re.test(out)) throw new Error(`COST.md has no block "${name}"`);
    out = out.replace(re, (_, a: string, b: string) => `${a}${text}\n${b}`);
  }
  return out;
}

/** The newest evidence file of a kind, e.g. step-6-2026-12-30-prices.json. */
export function newest<T>(kind: string, dir = 'docs/evidence'): T {
  const name = readdirSync(dir).filter((x) => new RegExp(`^step-6-\\d{4}-\\d\\d-\\d\\d-${kind}\\.json$`).test(x)).sort().at(-1);
  if (!name) throw new Error(`no step-6-*-${kind}.json in ${dir}`);
  return JSON.parse(readFileSync(`${dir}/${name}`, 'utf8')) as T;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const blocks = render(newest<Measurements>('measurements'), newest<Price[]>('prices'));
  writeFileSync('docs/COST.md', fill(readFileSync('docs/COST.md', 'utf8'), blocks));
  console.log(blocks.result);
  console.log('docs/COST.md updated');
}
