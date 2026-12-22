// The committed ops/ files are exactly what src/config renders (thresholds live only in config),
// and the alert sink logs real and virtual receive times per alert.
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Clock, FakeSource } from '../../src/clock/index.ts';
import { loadConfig } from '../../src/config/index.ts';
import { parseSchedule } from '../../src/config/schedule.ts';
import { renderOpsFiles } from '../../tools/ops/gen-alerts.ts';
import { linesFor, startAlertSink } from '../../tools/alertsink/sink.ts';

describe('generated ops files', () => {
  it('match src/config (run `npm run gen:alerts` after changing a threshold)', () => {
    for (const [path, content] of Object.entries(renderOpsFiles(loadConfig({})))) {
      expect(readFileSync(path, 'utf8'), path).toBe(content);
    }
  });

  it('take every threshold from config', () => {
    const base = loadConfig({});
    const files = renderOpsFiles({ ...base, alerts: { ...base.alerts, pageOldestUnconfirmedS: 123, pageCircuitNotClosedForS: 45, pageGroupWaitS: 7 } });
    expect(files['ops/prometheus/alerts.yml']).toContain('max(nk_oldest_unconfirmed_age_seconds) > 123');
    expect(files['ops/prometheus/alerts.yml']).toMatch(/alert: CircuitNotClosed\n\s+expr: max\(nk_circuit_state\) > 0\n\s+for: 45s/);
    expect(files['ops/alertmanager/alertmanager.yml']).toMatch(/receiver: page\n\s+group_wait: 7s/);
  });

  it('never scrape the warehouse simulator', () => {
    const prom = renderOpsFiles(loadConfig({}))['ops/prometheus/prometheus.yml'];
    expect(prom).not.toMatch(/targets: \['warehouse/);
    expect(prom).not.toContain('8090');
  });
});

describe('alert sink', () => {
  const T0 = Date.parse('2026-12-31T16:00:00+01:00');
  // Real start T0 at speed 1 from 16:00: virtual = real.
  const source = new FakeSource(T0);
  const clock = new Clock(parseSchedule({ name: 't', segments: [{ from: new Date(T0).toISOString(), speed: 1 }] }), T0, source);
  const webhook = {
    receiver: 'page',
    status: 'firing',
    alerts: [
      { status: 'firing', labels: { alertname: 'CircuitNotClosed', severity: 'page' }, annotations: { summary: 'circuit' }, startsAt: '2026-12-31T15:41:05Z', endsAt: '0001-01-01T00:00:00Z' },
    ],
  };

  it('turns a webhook into one line per alert with real, virtual and Prometheus times', () => {
    const lines = linesFor(webhook, '/page', T0 + 1000, clock);
    expect(lines).toEqual([
      {
        receivedAtReal: '2026-12-31T15:00:01.000Z',
        receivedAtVirtual: '2026-12-31T15:00:00.000Z',
        receiver: 'page',
        status: 'firing',
        alertname: 'CircuitNotClosed',
        severity: 'page',
        startsAt: '2026-12-31T15:41:05Z',
        startsAtVirtual: '2026-12-31T15:41:05.000Z',
        endsAt: null,
        summary: 'circuit',
      },
    ]);
  });

  it('appends posted alerts to the run file', async () => {
    const file = join(tmpdir(), `nk-alerts-${process.pid}.jsonl`);
    rmSync(file, { force: true });
    const server = startAlertSink({ port: 0, file, clock });
    await new Promise((r) => server.once('listening', r));
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/page`, { method: 'POST', body: JSON.stringify(webhook) });
    expect(res.status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/nope`, { method: 'POST', body: '{}' })).status).toBe(404);
    server.close();
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ alertname: 'CircuitNotClosed', severity: 'page' });
    rmSync(file, { force: true });
  });
});
