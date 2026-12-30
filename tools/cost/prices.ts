// Looks up every unit price COST.md uses in the public AWS price list for eu-central-1 (no account
// needed) and writes them with source URL, publication date and lookup date.
//   npm run cost:prices -- [--out docs/evidence/step-6-<date>-prices.json]
// A price that is missing, or that matches more than one line, is an error: prices are never guessed.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { realNow } from '../../src/clock/index.ts';

export const REGION = 'eu-central-1';
const url = (offer: string) => `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/${offer}/current/${REGION}/index.csv`;

export interface Price {
  id: string;
  usd: number;
  unit: string;
  what: string; // AWS's own description of the price
  sku: string;
  region: string;
  url: string;
  published: string; // date AWS published this price list
  lookedUp: string; // date we read it
}
interface Wanted {
  offer: string;
  usageType: string;
  match?: RegExp; // on the description, when one usage type has several products
  from?: string; // start of the volume tier (default 0)
}

/** Every price the model uses. */
export const WANTED = {
  fargateVcpuHour: { offer: 'AmazonECS', usageType: 'EUC1-Fargate-vCPU-Hours:perCPU' },
  fargateGbHour: { offer: 'AmazonECS', usageType: 'EUC1-Fargate-GB-Hours' },
  rdsTwoZonesHour: { offer: 'AmazonRDS', usageType: 'EUC1-Multi-AZUsage:db.t4g.small', match: /running PostgreSQL$/ },
  rdsOneZoneHour: { offer: 'AmazonRDS', usageType: 'EUC1-InstanceUsage:db.t4g.small', match: /running PostgreSQL$/ },
  rdsStorageTwoZones: { offer: 'AmazonRDS', usageType: 'EUC1-RDS:Multi-AZ-GP3-Storage', match: /for Multi-AZ deployments running PostgreSQL$/ },
  rdsStorageOneZone: { offer: 'AmazonRDS', usageType: 'EUC1-RDS:GP3-Storage', match: /running PostgreSQL$/ },
  albHour: { offer: 'AWSELB', usageType: 'EUC1-LoadBalancerUsage', match: /Application LoadBalancer-hour/ },
  albLcuHour: { offer: 'AWSELB', usageType: 'EUC1-LCUUsage', match: /used Application load balancer/ },
  ipv4Hour: { offer: 'AmazonVPC', usageType: 'EUC1-PublicIPv4:InUseAddress' },
  metricSample: { offer: 'AmazonPrometheus', usageType: 'EUC1-AMP:MetricSampleCount', match: /up to 2B/, from: '40000000' },
  metricStorageGb: { offer: 'AmazonPrometheus', usageType: 'EUC1-AMP:MetricStorageByteHrs', match: /above 10GB/, from: '10' },
  metricQuerySample: { offer: 'AmazonPrometheus', usageType: 'EUC1-AMP:QuerySamplesProcessed', match: /query samples processed/ },
  grafanaEditor: { offer: 'AmazonGrafana', usageType: 'EUC1-Grafana:EditorUser', match: /per Editor/ },
  logIngestGb: { offer: 'AmazonCloudWatch', usageType: 'EUC1-DataProcessing-Bytes' },
  logStorageGb: { offer: 'AmazonCloudWatch', usageType: 'EUC1-TimedStorage-ByteHrs' },
  archiveGb: { offer: 'AmazonS3GlacierDeepArchive', usageType: 'EUC1-TimedStorage-GDA-ByteHrs' },
  imageGb: { offer: 'AmazonECR', usageType: 'EUC1-TimedStorage-ByteHrs' },
  secret: { offer: 'AWSSecretsManager', usageType: 'EUC1-AWSSecretsManager-Secrets' },
  transferOutGb: { offer: 'AWSDataTransfer', usageType: 'EUC1-DataTransfer-Out-Bytes' },
  pageNotification: { offer: 'AmazonSNS', usageType: 'EUC1-DeliveryAttempts-HTTP' },
} satisfies Record<string, Wanted>;
export type PriceId = keyof typeof WANTED;

/** One CSV line; the price list quotes every field and doubles inner quotes. */
export function csvFields(line: string): string[] {
  return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1] ?? m[2] ?? '').replaceAll('""', '"'));
}

export function findPrice(id: string, w: Wanted, csv: string, lookedUp: string): Price {
  const lines = csv.split('\n');
  const head = lines.findIndex((l) => l.startsWith('"SKU"'));
  const published = csvFields(lines.find((l) => l.startsWith('"Publication Date"')) ?? '')[1];
  if (head < 0 || !published) throw new Error(`price list ${w.offer}: unexpected format`);
  const cols = csvFields(lines[head]!);
  const col = (f: string[], name: string) => f[cols.indexOf(name)] ?? '';
  const hits = lines.slice(head + 1).filter((l) => l.includes(`"${w.usageType}"`)).map(csvFields).filter(
    (f) => col(f, 'usageType') === w.usageType && col(f, 'TermType') === 'OnDemand' && col(f, 'StartingRange') === (w.from ?? '0')
      && (!w.match || w.match.test(col(f, 'PriceDescription').trim())),
  );
  const amounts = new Set(hits.map((f) => col(f, 'PricePerUnit')));
  if (amounts.size !== 1) throw new Error(`price ${id} (${w.usageType}): expected one price, found ${amounts.size}`);
  const f = hits[0]!;
  const region = col(f, 'Region Code') || col(f, 'From Region Code'); // data transfer names both ends
  if (col(f, 'Currency') !== 'USD' || region !== REGION) throw new Error(`price ${id}: not USD in ${REGION}`);
  return {
    id, usd: Number(col(f, 'PricePerUnit')), unit: col(f, 'Unit'), what: col(f, 'PriceDescription').trim(), sku: col(f, 'SKU'),
    region, url: url(w.offer), published: published.slice(0, 10), lookedUp,
  };
}

export async function lookUpAll(): Promise<Price[]> {
  const lookedUp = new Date(realNow()).toISOString().slice(0, 10);
  const wanted = Object.entries(WANTED) as Array<[string, Wanted]>;
  const offers = [...new Set(wanted.map(([, w]) => w.offer))];
  const lists = new Map(await Promise.all(offers.map(async (o) => {
    const res = await fetch(url(o));
    if (!res.ok) throw new Error(`${url(o)}: HTTP ${res.status}`);
    return [o, await res.text()] as const;
  })));
  return wanted.map(([id, w]) => findPrice(id, w, lists.get(w.offer)!, lookedUp));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const prices = await lookUpAll();
  const i = process.argv.indexOf('--out');
  const out = i >= 0 ? process.argv[i + 1]! : `docs/evidence/step-6-${prices[0]!.lookedUp}-prices.json`;
  writeFileSync(out, JSON.stringify(prices, null, 2) + '\n');
  for (const p of prices) console.log(`${p.id.padEnd(20)} $${p.usd} per ${p.unit}  (${p.what})`);
  console.log(`written to ${out}`);
}
