import { describe, expect, it } from 'vitest';
import { parseSchedule, realTimeSchedule } from '../../src/config/schedule.ts';
import { AbortError, Clock, FakeSource, realNow, systemSource } from '../../src/clock/index.ts';

const REAL_START = 1_000_000;
const V0 = Date.parse('2026-12-30T10:00:00+01:00');

// 10 s of virtual time at speed 1, then speed 10.
const twoSpeed = parseSchedule({
  name: 'two-speed',
  segments: [
    { from: '2026-12-30T10:00:00+01:00', to: '2026-12-30T10:00:10+01:00', speed: 1 },
    { from: '2026-12-30T10:00:10+01:00', speed: 10 },
  ],
});

describe('virtual clock with a fake real-time source', () => {
  it('a sleep that spans a segment boundary wakes at the exact virtual time', async () => {
    const source = new FakeSource(REAL_START);
    const clock = new Clock(twoSpeed, REAL_START, source);
    await source.advanceBy(5_000); // virtual 10:00:05
    expect(clock.now()).toBe(V0 + 5_000);

    let wokeAt: number | undefined;
    let wokeReal: number | undefined;
    void clock.sleep(30_000).then(() => {
      wokeAt = clock.now();
      wokeReal = source.now();
    });
    await source.advanceBy(7_499);
    expect(wokeAt).toBeUndefined();
    await source.advanceBy(1);
    // 5 s real at speed 1 to the boundary, then 25 s virtual at speed 10 = 2.5 s real.
    expect(wokeAt).toBe(V0 + 35_000);
    expect(wokeReal).toBe(REAL_START + 5_000 + 7_500);
  });

  it('before the real start, virtual time waits at the schedule start', async () => {
    const source = new FakeSource(REAL_START - 3_000);
    const clock = new Clock(twoSpeed, REAL_START, source);
    expect(clock.now()).toBe(V0);
    let woke = false;
    void clock.sleep(1_000).then(() => (woke = true));
    await source.advanceBy(3_999);
    expect(woke).toBe(false);
    await source.advanceBy(1);
    expect(woke).toBe(true);
  });

  it('timeoutSignal aborts after the virtual delay, not the real one', async () => {
    const source = new FakeSource(REAL_START);
    const clock = new Clock(twoSpeed, REAL_START, source);
    await source.advanceBy(10_000); // at the boundary; speed 10 from here
    const signal = clock.timeoutSignal(20_000);
    await source.advanceBy(1_999);
    expect(signal.aborted).toBe(false);
    await source.advanceBy(1);
    expect(signal.aborted).toBe(true);
  });

  it('an aborted sleep rejects with AbortError', async () => {
    const source = new FakeSource(REAL_START);
    const clock = new Clock(twoSpeed, REAL_START, source);
    const controller = new AbortController();
    const sleeping = clock.sleep(60_000, controller.signal);
    controller.abort();
    await expect(sleeping).rejects.toBeInstanceOf(AbortError);
    expect(source.pending()).toBe(0);
  });

  it('every() ticks at fixed virtual times across a speed change', async () => {
    const source = new FakeSource(REAL_START);
    const clock = new Clock(twoSpeed, REAL_START, source);
    const ticks: number[] = [];
    const stop = clock.every(4_000, (at) => {
      ticks.push(at - V0);
    });
    await source.advanceBy(12_000); // virtual 10 s + 20 s = 30 s
    stop();
    expect(ticks).toEqual([4_000, 8_000, 12_000, 16_000, 20_000, 24_000, 28_000]);
  });
});

describe('virtual clock with real timers', () => {
  it('fires real timers at the virtual time and never early (speed 600)', async () => {
    const start = realNow();
    const schedule = parseSchedule({
      name: 'fast',
      segments: [{ from: '2026-12-30T22:00:00+01:00', speed: 600 }],
    });
    const clock = new Clock(schedule, start, systemSource);
    const target = clock.now() + 60_000; // 100 ms real
    await clock.sleepUntil(target);
    const realElapsed = realNow() - start;
    expect(clock.now()).toBeGreaterThanOrEqual(target);
    expect(realElapsed).toBeGreaterThanOrEqual(99);
    expect(realElapsed).toBeLessThan(1_000);
  });

  it('real time throughout behaves like the wall clock', async () => {
    const start = realNow();
    const clock = new Clock(realTimeSchedule(start), start, systemSource);
    const before = clock.now();
    await clock.sleep(50);
    expect(clock.now() - before).toBeGreaterThanOrEqual(50);
    expect(Math.abs(clock.now() - realNow())).toBeLessThanOrEqual(1);
  });
});
