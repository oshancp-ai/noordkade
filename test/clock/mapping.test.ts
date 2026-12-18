import { describe, expect, it } from 'vitest';
import { loadSchedule, parseSchedule, realTimeSchedule, ScheduleError } from '../../src/config/schedule.ts';
import { TimeMapping } from '../../src/clock/mapping.ts';

const REAL_START = Date.parse('2027-02-01T09:00:00Z');
const cert = loadSchedule('certification', REAL_START);

describe('schedule parsing', () => {
  it('loads the certification schedule with the real-time window at speed 1', () => {
    const realWindow = cert.segments.find((s) => s.speed === 1)!;
    expect(new Date(realWindow.virtualFrom).toISOString()).toBe('2026-12-31T15:00:00.000Z'); // 16:00 +01:00
    expect(new Date(realWindow.virtualTo).toISOString()).toBe('2026-12-31T16:30:00.000Z'); // 17:30 +01:00
    expect(cert.segments.at(-1)!.virtualTo).toBe(Infinity);
  });

  it.each([
    ['empty', { name: 'x', segments: [] }],
    ['gap between segments', { name: 'x', segments: [
      { from: '2026-12-30T06:00:00+01:00', to: '2026-12-30T07:00:00+01:00', speed: 1 },
      { from: '2026-12-30T08:00:00+01:00', speed: 1 },
    ] }],
    ['closed last segment', { name: 'x', segments: [{ from: '2026-12-30T06:00:00+01:00', to: '2026-12-30T07:00:00+01:00', speed: 1 }] }],
    ['zero speed', { name: 'x', segments: [{ from: '2026-12-30T06:00:00+01:00', speed: 0 }] }],
    ['no UTC offset', { name: 'x', segments: [{ from: '2026-12-30T06:00:00', speed: 1 }] }],
  ])('rejects a schedule with %s', (_label, input) => {
    expect(() => parseSchedule(input as never)).toThrow(ScheduleError);
  });
});

describe('time mapping', () => {
  const m = new TimeMapping(cert, REAL_START);

  it('maps real to virtual and back at every segment, both ways', () => {
    for (const s of cert.segments) {
      const end = Number.isFinite(s.virtualTo) ? s.virtualTo : s.virtualFrom + 86_400_000;
      for (const f of [0, 0.25, 0.5, 0.999]) {
        const v = s.virtualFrom + (end - s.virtualFrom) * f;
        expect(m.toVirtual(m.toReal(v))).toBeCloseTo(v, 3);
      }
    }
    for (let real = REAL_START; real < REAL_START + 4 * 3_600_000; real += 7_919) {
      expect(m.toReal(m.toVirtual(real))).toBeCloseTo(real, 3);
    }
  });

  it('is continuous and monotonic across segment boundaries', () => {
    let previous = -Infinity;
    for (const s of cert.segments.slice(1)) {
      const r = m.toReal(s.virtualFrom);
      expect(m.toVirtual(r - 1e-6)).toBeCloseTo(s.virtualFrom, 0);
      expect(m.toVirtual(r)).toBeCloseTo(s.virtualFrom, 6);
      expect(r).toBeGreaterThan(previous);
      previous = r;
    }
  });

  it('runs each segment at its own speed', () => {
    for (const s of cert.segments) {
      const r = m.toReal(s.virtualFrom);
      expect(m.toVirtual(r + 1000) - m.toVirtual(r)).toBeCloseTo(1000 * s.speed, 3);
    }
  });

  it('holds virtual time at the start before the real start', () => {
    expect(m.toVirtual(REAL_START - 60_000)).toBe(cert.segments[0]!.virtualFrom);
  });

  it('real time throughout is the identity from the real start on', () => {
    const rt = new TimeMapping(realTimeSchedule(REAL_START), REAL_START);
    expect(rt.toVirtual(REAL_START + 12_345)).toBe(REAL_START + 12_345);
    expect(rt.toReal(REAL_START + 12_345)).toBe(REAL_START + 12_345);
  });

  it('records how long the provisional certification run takes in real time', () => {
    const lastStart = cert.segments.at(-1)!.virtualFrom;
    const tailEnd = lastStart + 5 * 3_600_000; // until 12:00 on the last tail day
    const realMinutes = (m.toReal(tailEnd) - REAL_START) / 60_000;
    expect(realMinutes).toBeGreaterThan(90); // at least the real-time window
    expect(realMinutes).toBeLessThan(180);
  });
});
