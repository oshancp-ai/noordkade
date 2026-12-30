// Step 6: the cost arithmetic (by hand-worked examples), the price evidence, and that COST.md and
// the ADR are complete and up to date.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHOICES, costs, fill, newest, render, type Measurements } from '../../tools/cost/model.ts';
import { csvFields, findPrice, REGION, WANTED, type Price, type PriceId } from '../../tools/cost/prices.ts';

const zero = Object.fromEntries(Object.keys(WANTED).map((k) => [k, 0])) as Record<PriceId, number>;
const orders = {
  orders: 1000, lines: 10_000, outbox: { rows: 1000, calls: 1100 },
  tables: {
    orders: { rows: 1000, bytes: 1_000_000, indexBytes: 500_000 },
    order_lines: { rows: 10_000, bytes: 4_000_000, indexBytes: 1_000_000 },
  },
  logs: { 'intake-1': { lines: 1000, bytes: 474_000 }, 'postgres-1': { lines: 9, bytes: 9e9 } },
};
const m = {
  quarterEnd: [{ share: 0, orders, peakHourOrders: 900, peakHour: { seconds: 3600, processCpuSeconds: {}, processMaxRssBytes: {}, seriesPerScrape: { 'intake@a': 200, 'worker@b': 150, 'worker@c': 100 }, containerCpuPercent: {} } }],
  idle: { seconds: 600, processCpuSeconds: {}, processMaxRssBytes: {}, seriesPerScrape: {}, logBytes: { 'intake-1': 0 }, ruleQuerySamples: 0, snapshotSeconds: 600, containerCpuSeconds: {}, containerMemoryBytes: {} },
  normal: orders,
} satisfies Measurements;

describe('cost model', () => {
  it('spreads a fixed month over a normal day and over the two quarter-end days', () => {
    const r = costs(m, { ...zero, rdsTwoZonesHour: 1 }); // $730 a month = $24 a day
    expect(r.fixedPerMonth).toBeCloseTo(730);
    expect(r.normalPer1000).toBeCloseTo(24 / 2.2);
    expect(r.quarterEndPer1000).toBeCloseTo(48 / 7);
    expect(r.quarterEndMonthPer1000).toBeCloseTo(730 / (66.9167 + 2.6), 3);
  });

  it('adds the cost per order to both', () => {
    const r = costs(m, { ...zero, logIngestGb: 1 }); // (474 + 26) B x 1,000 orders = 0.0005 GB
    expect(r.variablePer1000).toBeCloseTo(0.0005);
    expect([r.normalPer1000, r.quarterEndPer1000]).toEqual([r.variablePer1000, r.variablePer1000]);
  });

  it('sizes the database for 13 months and five quarter ends', () => {
    const r = costs(m, { ...zero, rdsStorageTwoZones: 1 });
    expect(r.onlineOrders).toBeCloseTo(13 * 66_916.67 + 13_000, 0);
    expect(r.bytesPerOrder).toBe(5000);
    expect(r.dbGb).toBeCloseTo(4.41, 2);
    expect(r.fixedPerMonth).toBe(20); // the minimum size
    expect(costs(m, zero, CHOICES, { linesFactor: 10 }).dbProvisionedGb).toBe(52); // 41,000 B x 882,917 / 0.7
  });

  it('keeps 71 months in the archive, without indexes', () => {
    // 3,500 B x 71 x (66,916.67 + 866.67) = 16.844 GB
    expect(costs(m, { ...zero, archiveGb: 1 }).fixedPerMonth).toBeCloseTo(16.844, 2);
  });

  it('counts metric samples of intake and both relays after the free ones', () => {
    // (200 + 2 x 150) series / 5 s x 2,628,000 s = 262.8M; minus 40M
    expect(costs(m, { ...zero, metricSample: 1e-6 }).fixedPerMonth).toBeCloseTo(222.8);
  });

  it('prices one zone and a second intake task as variants', () => {
    const p = { ...zero, rdsTwoZonesHour: 2, rdsOneZoneHour: 1, fargateVcpuHour: 1, ipv4Hour: 0 };
    const base = costs(m, p).fixedPerMonth;
    expect(base - costs(m, p, CHOICES, { oneZone: true }).fixedPerMonth).toBeCloseTo(730);
    const two = { ...CHOICES, intake: { ...CHOICES.intake, tasks: 2 } };
    expect(costs(m, p, two).fixedPerMonth - base).toBeCloseTo(730);
    // Its own 200 metric series: 200 / 5 s x 2,628,000 s = 105.12M samples.
    const s = { ...zero, metricSample: 1e-6 };
    expect(costs(m, s, two).fixedPerMonth - costs(m, s).fixedPerMonth).toBeCloseTo(105.12);
  });
});

describe('price lookup', () => {
  const head = '"Publication Date","2026-12-18T17:57:24Z"\n"SKU","TermType","PriceDescription","StartingRange","Unit","PricePerUnit","Currency","usageType","Region Code"\n';
  const line = (usd: string, region = REGION, what = 'a ""b"", c') => `"S1","OnDemand","${what}","0","Hrs","${usd}","USD","U","${region}"\n`;
  const w = { offer: 'X', usageType: 'U' };

  it('reads quoted fields with commas and quotes', () => {
    expect(csvFields('"a","b ""c"", d",,"e"')).toEqual(['a', 'b "c", d', '', 'e']);
  });
  it('returns the price with region, dates and URL', () => {
    expect(findPrice('p', w, head + line('0.5'), '2026-12-30')).toMatchObject({ usd: 0.5, region: REGION, published: '2026-12-18', lookedUp: '2026-12-30', what: 'a "b", c' });
  });
  it('fails on a missing, ambiguous or foreign price, never guesses', () => {
    expect(() => findPrice('p', w, head, 'd')).toThrow('found 0');
    expect(() => findPrice('p', w, head + line('0.5') + line('0.6'), 'd')).toThrow('found 2');
    expect(() => findPrice('p', w, head + line('0.5', 'us-east-1'), 'd')).toThrow('not USD in');
  });
});

describe('deliverables', () => {
  const doc = readFileSync('docs/COST.md', 'utf8');
  const prices = newest<Price[]>('prices');

  it('every price has eu-central-1, a source URL and a lookup date', () => {
    expect(prices.map((p) => p.id).sort()).toEqual(Object.keys(WANTED).sort());
    for (const p of prices) {
      expect(p.region).toBe(REGION);
      expect(p.url).toMatch(/^https:\/\/pricing\.us-east-1\.amazonaws\.com\/.*\/eu-central-1\//);
      expect(p.lookedUp).toMatch(/^\d{4}-\d\d-\d\d$/);
      expect(doc).toContain(p.url);
    }
  });

  it('COST.md matches the measurements and prices (run `npm run cost`)', () => {
    expect(fill(doc, render(newest<Measurements>('measurements'), prices))).toBe(doc);
    expect(doc).toMatch(/\*\*Normal volume\*\*.*\*\*\$\d+\.\d\d\*\*/);
    expect(doc).toMatch(/\*\*Quarter end\*\*.*\*\*\$\d+\.\d\d\*\*/);
  });

  it('the ADR lists every assumption of REQUIREMENTS.md', () => {
    const ids = (file: string) => [...readFileSync(file, 'utf8').matchAll(/^\| (A\d+) \|/gm)].map((x) => x[1]);
    const required = ids('docs/REQUIREMENTS.md');
    expect(required).toHaveLength(15);
    expect(ids('docs/adr/0001-order-intake-architecture.md')).toEqual(required);
  });
});
