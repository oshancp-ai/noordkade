// Alert sink: receives Alertmanager webhooks (/page, /warn) and appends one JSON line per alert
// to runs/<RUN_ID>/alerts.jsonl with the real and the virtual receive time. The receive time of
// the first PAGE is "the page" (when the on-call phone would ring).
import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname } from 'node:path';
import { realNow, type Clock } from '../../src/clock/index.ts';

export interface AlertLine {
  receivedAtReal: string;
  receivedAtVirtual: string;
  receiver: string;
  status: string;
  alertname: string;
  severity: string;
  startsAt: string; // Prometheus (real time)
  startsAtVirtual: string | null;
  endsAt: string | null;
  summary: string | null;
}

interface Webhook {
  receiver?: string;
  alerts?: Array<{ status?: string; labels?: Record<string, string>; annotations?: Record<string, string>; startsAt?: string; endsAt?: string }>;
}

const ZERO = '0001-01-01T00:00:00Z';

export function linesFor(body: Webhook, path: string, receivedReal: number, clock: Pick<Clock, 'now' | 'mapping'>): AlertLine[] {
  const receiver = body.receiver ?? path.replace(/^\//, '');
  return (body.alerts ?? []).map((a) => {
    const starts = a.startsAt ? Date.parse(a.startsAt) : Number.NaN;
    return {
      receivedAtReal: new Date(receivedReal).toISOString(),
      receivedAtVirtual: new Date(clock.now()).toISOString(),
      receiver,
      status: a.status ?? 'unknown',
      alertname: a.labels?.alertname ?? 'unknown',
      severity: a.labels?.severity ?? 'unknown',
      startsAt: a.startsAt ?? '',
      startsAtVirtual: Number.isFinite(starts) ? new Date(Math.round(clock.mapping.toVirtual(starts))).toISOString() : null,
      endsAt: a.endsAt && a.endsAt !== ZERO ? a.endsAt : null,
      summary: a.annotations?.summary ?? null,
    };
  });
}

export function startAlertSink(opts: { port: number; file: string; clock: Clock; log?: (line: AlertLine) => void }): Server {
  mkdirSync(dirname(opts.file), { recursive: true });
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    if (req.method !== 'POST' || (req.url !== '/page' && req.url !== '/warn')) {
      res.writeHead(404).end();
      return;
    }
    const receivedReal = realNow();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const lines = linesFor(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Webhook, req.url!, receivedReal, opts.clock);
        for (const l of lines) {
          appendFileSync(opts.file, `${JSON.stringify(l)}\n`);
          opts.log?.(l);
        }
        res.writeHead(200).end();
      } catch {
        res.writeHead(400).end();
      }
    });
  });
  server.listen(opts.port);
  return server;
}
