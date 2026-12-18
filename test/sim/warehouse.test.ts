// Done-check (Step 1, simulator): 409 on a repeat (including a late record after a hang),
// 422 deterministic, 429 at 21 concurrent calls; plus outage, lookup, fault mix and journal.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/index.ts';
import { seededRng } from '../../sim/random.ts';
import { drawFault } from '../../sim/warehouse/behaviour.ts';
import { WarehouseState } from '../../sim/warehouse/state.ts';
import { lookup, sendOrder, startSim, validLines, type SimHarness } from './helpers.ts';

let h: SimHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('warehouse simulator', () => {
  it('records a new order (201) and answers 409 to the same order number again', async () => {
    h = await startSim({ speed: 100 });
    const lines = validLines(h.catalogue);
    expect((await sendOrder(h, 'NK-1', lines)).status).toBe(201);
    expect((await sendOrder(h, 'NK-1', lines)).status).toBe(409);
    const rec = h.state.get('NK-1')!;
    expect(rec.recordedAt).not.toBeNull();
    expect(rec.attempts.map((a) => a.outcome)).toEqual(['recorded', 'known']);
  });

  it('takes the configured latency in virtual time', async () => {
    h = await startSim({ speed: 100 });
    const before = h.clock.now();
    await sendOrder(h, 'NK-LAT', validLines(h.catalogue));
    expect(h.clock.now() - before).toBeGreaterThanOrEqual(h.cfg.latencyMs);
  });

  it('a hung call that recorded answers 409 to our retry after the timeout', async () => {
    // Attempt 1 hangs and records at 8 s; we time out at 20 s and retry.
    h = await startSim({
      speed: 100,
      faultOverride: (_no, attempt) => (attempt === 1 ? { kind: 'hang', recordAfterMs: 8_000 } : undefined),
    });
    const lines = validLines(h.catalogue);
    expect((await sendOrder(h, 'NK-2', lines)).status).toBe('timeout');
    expect((await sendOrder(h, 'NK-2', lines)).status).toBe(409);
    const rec = h.state.get('NK-2')!;
    expect(rec.recordedByAttempt).toBe(1);
    expect(rec.attempts.map((a) => a.outcome)).toEqual(['hang', 'known']);
  });

  it('a hung call that records LATE, after our retry recorded, leaves exactly one record', async () => {
    // Attempt 1 hangs and would record at 40 s; we time out at 20 s, retry and get 201.
    h = await startSim({
      speed: 100,
      faultOverride: (_no, attempt) => (attempt === 1 ? { kind: 'hang', recordAfterMs: 40_000 } : undefined),
    });
    const lines = validLines(h.catalogue);
    expect((await sendOrder(h, 'NK-3', lines)).status).toBe('timeout');
    expect((await sendOrder(h, 'NK-3', lines)).status).toBe(201);
    await h.warehouse.settled(); // the late record runs and finds the order known
    expect((await sendOrder(h, 'NK-3', lines)).status).toBe(409);
    const rec = h.state.get('NK-3')!;
    expect(rec.recordedByAttempt).toBe(2);
    expect(rec.lateRecordNoops).toBe(1);
    expect(rec.attempts.map((a) => a.outcome)).toEqual(['hang', 'recorded', 'known']);
    expect(h.state.dump(h.clock.now()).orders.filter((o) => o.recordedAt !== null)).toHaveLength(1);
  });

  it('a hung call that never records lets our retry record it (201)', async () => {
    h = await startSim({
      speed: 100,
      faultOverride: (_no, attempt) => (attempt === 1 ? { kind: 'hang', recordAfterMs: null } : undefined),
    });
    const lines = validLines(h.catalogue);
    expect((await sendOrder(h, 'NK-4', lines)).status).toBe('timeout');
    await h.warehouse.settled();
    expect((await sendOrder(h, 'NK-4', lines)).status).toBe(201);
  });

  it('a quick 503 records nothing', async () => {
    h = await startSim({
      speed: 100,
      faultOverride: (_no, attempt) => (attempt === 1 ? { kind: 'unavailable' } : undefined),
    });
    const lines = validLines(h.catalogue);
    expect((await sendOrder(h, 'NK-5', lines)).status).toBe(503);
    expect(h.state.isRecorded('NK-5')).toBe(false);
    expect((await sendOrder(h, 'NK-5', lines)).status).toBe(201);
  });

  it.each([
    ['UNKNOWN_PRODUCT', (l: ReturnType<typeof validLines>) => [{ ...l[0]!, productCode: 'NK-99999' }]],
    ['PRICE_MISMATCH', (l: ReturnType<typeof validLines>) => [{ ...l[0]!, unitPrice: '0.01' }]],
    ['PROMOTION_INVALID', (l: ReturnType<typeof validLines>) => [{ ...l[0]!, promotionCode: 'NOT-A-PROMO' }]],
  ])('rejects %s deterministically: same order, retry and identical re-entry', async (code, plant) => {
    h = await startSim({ speed: 100 });
    const bad = plant(validLines(h.catalogue));
    const answers = [
      await sendOrder(h, 'NK-6', bad),
      await sendOrder(h, 'NK-6', bad), // retry, same order number
      await sendOrder(h, 'NK-7', bad), // identical re-entry, new order number
    ];
    for (const a of answers) {
      expect(a.status).toBe(422);
      expect(a.body).toMatchObject({ code });
    }
    expect(h.state.isRecorded('NK-6')).toBe(false);
    expect(h.state.isRecorded('NK-7')).toBe(false);
  });

  it('answers 429 with Retry-After to the 21st concurrent call, and frees slots of abandoned calls (A5)', async () => {
    // Speed 10: the 8 s latency is 800 ms real, so all 21 calls overlap.
    h = await startSim({ speed: 10 });
    const lines = validLines(h.catalogue);
    const results = await Promise.all(Array.from({ length: 21 }, (_, i) => sendOrder(h!, `NK-C${i}`, lines)));
    const tooMany = results.filter((r) => r.status === 429);
    expect(tooMany).toHaveLength(1);
    expect(tooMany[0]!.retryAfter).toBe(String(h.cfg.retryAfterS));
    expect(results.filter((r) => r.status === 201)).toHaveLength(20);
    expect(h.warehouse.inFlight()).toBe(0);

    // 20 calls abandoned at 1 s virtual: their slots are free again.
    const abandoned = await Promise.all(Array.from({ length: 20 }, (_, i) => sendOrder(h!, `NK-A${i}`, lines, 1_000)));
    expect(abandoned.every((r) => r.status === 'timeout')).toBe(true);
    await h.clock.sleep(1_000);
    expect(h.warehouse.inFlight()).toBe(0);
  });

  it('records nothing during an outage, the lookup is down, and orders go through after it', async () => {
    h = await startSim({ speed: 100 });
    const lines = validLines(h.catalogue);
    expect((await sendOrder(h, 'NK-8', lines)).status).toBe(201);
    await fetch(`${h.url}/admin/outage/start`, { method: 'POST' });
    expect((await sendOrder(h, 'NK-9', lines)).status).toBe('timeout');
    expect((await lookup(h, 'NK-8')).status).toBe('timeout');
    expect(h.state.isRecorded('NK-9')).toBe(false);
    await fetch(`${h.url}/admin/outage/stop`, { method: 'POST' });
    expect((await sendOrder(h, 'NK-9', lines)).status).toBe(201);
    expect(h.state.get('NK-9')!.attempts.map((a) => a.outcome)).toEqual(['outage', 'recorded']);
    expect(h.state.dump(h.clock.now()).outageEvents.map((e) => [e.active, e.cause])).toEqual([
      [true, 'admin'],
      [false, 'admin'],
    ]);
  });

  it('runs the scheduled outage window by the clock (A1)', async () => {
    // Start 30 s before a 1-minute scheduled outage.
    h = await startSim({
      speed: 100,
      startAt: '2026-12-31T16:39:30+01:00',
      warehouse: { outageMinutes: 1 },
    });
    const lines = validLines(h.catalogue);
    expect(h.warehouse.outage.isActive()).toBe(false);
    await h.clock.sleepUntil(Date.parse('2026-12-31T16:40:01+01:00'));
    expect(h.warehouse.outage.isActive()).toBe(true);
    expect((await sendOrder(h, 'NK-10', lines, 5_000)).status).toBe('timeout');
    await h.clock.sleepUntil(Date.parse('2026-12-31T16:41:01+01:00'));
    expect(h.warehouse.outage.isActive()).toBe(false);
    expect((await sendOrder(h, 'NK-10', lines)).status).toBe(201);
    expect(h.state.dump(h.clock.now()).outageEvents.map((e) => [e.active, e.cause])).toEqual([
      [true, 'schedule'],
      [false, 'schedule'],
    ]);
  });

  it('lookup finds recorded orders (200) and not others (404)', async () => {
    h = await startSim({ speed: 100 });
    await sendOrder(h, 'NK-11', validLines(h.catalogue));
    expect((await lookup(h, 'NK-11')).status).toBe(200);
    expect((await lookup(h, 'NK-12')).status).toBe(404);
  });

  it('keeps its records across a restart (journal replay)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nk-journal-'));
    const journalPath = join(dir, 'journal.jsonl');
    try {
      h = await startSim({ speed: 100, journalPath });
      await sendOrder(h, 'NK-13', validLines(h.catalogue));
      const before = h.state.dump(0).orders;
      await h.close();
      h = undefined;
      const replayed = new WarehouseState(journalPath);
      expect(replayed.dump(0).orders).toEqual(before);
      expect(replayed.isRecorded('NK-13')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fault draw', () => {
  it('matches the configured rates (10% failures, half timeouts, A2/A3)', () => {
    const cfg = { ...loadConfig({}).warehouse, timeoutRecordedShare: 0.5 };
    const rng = seededRng(42);
    const n = 200_000;
    let unavailable = 0;
    let hang = 0;
    let recordedHang = 0;
    for (let i = 0; i < n; i++) {
      const f = drawFault(rng, cfg);
      if (f.kind === 'unavailable') unavailable++;
      if (f.kind === 'hang') {
        hang++;
        if (f.recordAfterMs !== null) {
          recordedHang++;
          expect(f.recordAfterMs).toBeGreaterThanOrEqual(cfg.latencyMs);
          expect(f.recordAfterMs).toBeLessThanOrEqual(cfg.hangMs);
        }
      }
    }
    expect((unavailable + hang) / n).toBeCloseTo(0.1, 2);
    expect(hang / (unavailable + hang)).toBeCloseTo(0.5, 1);
    expect(recordedHang / hang).toBeCloseTo(0.5, 1);
  });

  it.each([
    { share: 0, outcome: 'never records' },
    { share: 1, outcome: 'records' },
  ])('with WAREHOUSE_TIMEOUT_RECORDED_SHARE=$share every hang $outcome', ({ share }) => {
    const cfg = { ...loadConfig({}).warehouse, failureRate: 1, timeoutShare: 1, timeoutRecordedShare: share };
    const rng = seededRng(1);
    for (let i = 0; i < 1000; i++) {
      const f = drawFault(rng, cfg);
      expect(f.kind).toBe('hang');
      expect(f.kind === 'hang' && f.recordAfterMs !== null).toBe(share === 1);
    }
  });
});
