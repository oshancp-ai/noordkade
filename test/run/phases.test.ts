import { describe, expect, it } from 'vitest';
import { loadSchedule } from '../../src/config/schedule.ts';
import { answeredButResent, reentryPhase, reentryPhases, timeoutsBySegment, verifyWorkerKill, type SimOrder } from '../../tools/run/phases.ts';

const t = (hhmmss: string) => Date.parse(`2026-12-31T${hhmmss}+01:00`);

describe('re-entries by phase relative to the operations replay', () => {
  it('before the replay, during the drain (inclusive), after the drain', () => {
    const replay = t('17:01:00');
    const drained = t('17:04:00');
    expect(reentryPhase(t('16:55:00'), replay, drained)).toBe('before-replay');
    expect(reentryPhase(replay, replay, drained)).toBe('during-drain');
    expect(reentryPhase(drained, replay, drained)).toBe('during-drain');
    expect(reentryPhase(t('17:04:01'), replay, drained)).toBe('after-drain');
    expect(reentryPhase(t('17:10:00'), replay, null)).toBe('during-drain'); // never drained
    expect(reentryPhase(t('17:10:00'), null, null)).toBe('no-replay');
  });

  it('counts every phase, including empty ones', () => {
    const r = reentryPhases([{ ref: 'a', sentAt: t('16:58:00') }, { ref: 'b', sentAt: t('17:02:00') }], t('17:01:00'), t('17:04:00'));
    expect(r.counts).toEqual({ 'before-replay': 1, 'during-drain': 1, 'after-drain': 0, 'no-replay': 0 });
    expect(r.list.map((x) => x.phase)).toEqual(['before-replay', 'during-drain']);
  });
});

describe('worker kill verification', () => {
  const killed = { atVirtual: new Date(t('16:20:00')).toISOString() };
  const leaseUntil = new Date(t('16:20:50')).toISOString();
  const report = { killed, leased: [{ orderNo: 'NK-1', attemptsAtKill: 1, leaseUntil }] };
  const sim = (attempts: SimOrder['attempts'], recordedAt: number | null = t('16:20:08')): Map<string, SimOrder> =>
    new Map([['NK-1', { orderNo: 'NK-1', recordedAt, attempts }]]);

  it('ok: resent after the lease ran out, 409, one record, FULFILLED', () => {
    const v = verifyWorkerKill(report, new Map([['NK-1', 'FULFILLED']]), sim([{ n: 1, at: t('16:19:59'), outcome: 'recorded' }, { n: 2, at: t('16:21:00'), outcome: 'known' }]));
    expect(v.ok).toBe(true);
    expect(v.orders[0]).toMatchObject({ resent: true, resentAfterLease: true, finished: true, recordsOk: true, outcomesAfterKill: ['known'] });
  });

  it('not ok: resent before the lease ran out (a double claim)', () => {
    const v = verifyWorkerKill(report, new Map([['NK-1', 'FULFILLED']]), sim([{ n: 1, at: t('16:19:59'), outcome: 'recorded' }, { n: 2, at: t('16:20:10'), outcome: 'known' }]));
    expect(v.ok).toBe(false);
    expect(v.orders[0]!.resentAfterLease).toBe(false);
  });

  it('not ok: never resent, or not finished, or nothing leased at all', () => {
    expect(verifyWorkerKill(report, new Map([['NK-1', 'FULFILLED']]), sim([{ n: 1, at: t('16:19:59'), outcome: 'recorded' }])).ok).toBe(false);
    expect(verifyWorkerKill(report, new Map([['NK-1', 'RETRY_WAIT']]), sim([{ n: 2, at: t('16:21:00'), outcome: 'hang' }], null)).ok).toBe(false);
    expect(verifyWorkerKill({ killed, leased: [] }, new Map(), new Map()).ok).toBe(false);
  });

  it('FAILED (422) after the kill is fine with no record', () => {
    const v = verifyWorkerKill(report, new Map([['NK-1', 'FAILED']]), sim([{ n: 2, at: t('16:21:00'), outcome: 'rejected' }], null));
    expect(v.ok).toBe(true);
  });
});

describe('timeouts per schedule segment (compression-only vs real time)', () => {
  const schedule = loadSchedule(
    JSON.stringify({
      name: 'x',
      segments: [
        { from: '2026-12-31T15:00:00+01:00', to: '2026-12-31T16:00:00+01:00', speed: 600 },
        { from: '2026-12-31T16:00:00+01:00', to: '2026-12-31T17:30:00+01:00', speed: 1 },
        { from: '2026-12-31T17:30:00+01:00', speed: 60 },
      ],
    }),
    0,
  );

  it('splits client no-answers and relay answered-but-resent calls into real-time and compressed', () => {
    const r = timeoutsBySegment(schedule.segments, [{ at: t('15:10:00') }, { at: t('16:30:00') }], [{ at: t('15:20:00') }, { at: t('18:00:00') }]);
    expect(r.segments.map((s) => [s.speed, s.clientNoAnswer, s.relayAnsweredButResent])).toEqual([[600, 1, 1], [1, 1, 0], [60, 0, 1]]);
    expect(r.realTime).toEqual({ clientNoAnswer: 1, relayAnsweredButResent: 0 });
    expect(r.compressed).toEqual({ clientNoAnswer: 1, relayAnsweredButResent: 2 });
    expect(r.segments[2]!.to).toBeNull();
  });

  it('answered-but-resent: only answered attempts (2xx, 409, 422) followed by another attempt; exclusions honoured', () => {
    const orders: SimOrder[] = [
      { orderNo: 'A', recordedAt: 1, attempts: [{ n: 1, at: 10, outcome: 'recorded' }, { n: 2, at: 20, outcome: 'known' }] },
      { orderNo: 'B', recordedAt: 1, attempts: [{ n: 1, at: 10, outcome: 'unavailable' }, { n: 2, at: 20, outcome: 'hang' }, { n: 3, at: 30, outcome: 'known' }] },
      { orderNo: 'C', recordedAt: 1, attempts: [{ n: 1, at: 10, outcome: 'recorded' }] },
      { orderNo: 'K', recordedAt: 1, attempts: [{ n: 1, at: 10, outcome: 'recorded' }, { n: 2, at: 90, outcome: 'known' }] },
    ];
    expect(answeredButResent(orders, new Set(['K']))).toEqual([{ at: 10 }]);
  });
});
