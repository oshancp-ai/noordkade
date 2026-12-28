// The Step 4 verdict: page before the first problem a user could see after the outage started.
import { describe, expect, it } from 'vitest';
import { judge } from '../../tools/run/judge.ts';

const T = Date.parse('2026-12-31T16:40:00+01:00');
const s = (sec: number, what: string) => ({ at: T + sec * 1000, what });
const base = { outageStart: T, targetMs: 300_000 };

describe('detection verdict', () => {
  it('passes when the page comes before both (a) and (b), and reports the lead and the target', () => {
    const v = judge({ ...base, pages: [s(100, 'CircuitNotClosed')], seen: [s(900, 'delayed-seen')], possible: [s(590, 'delayed_at'), s(900, 'unfulfilled-15m')] });
    expect(v.pass).toBe(true);
    expect(v.firstProblemAfterOutage).toEqual(s(590, 'delayed_at'));
    expect(v.pageLeadMs).toBe(490_000);
    expect(v.pageAfterOutageStartMs).toBe(100_000);
    expect(v.targetMet).toBe(true);
  });

  it('gates on the earlier of (a) and (b)', () => {
    const v = judge({ ...base, pages: [s(400, 'OldestUnconfirmedOrder')], seen: [s(300, 'intake-error')], possible: [s(600, 'delayed_at')] });
    expect(v.firstProblemAfterOutage?.what).toBe('intake-error');
    expect(v.pagedBeforeProblem).toBe(false);
    expect(v.pass).toBe(false);
  });

  it('fails without any page after the outage started', () => {
    expect(judge({ ...base, pages: [], seen: [s(600, 'delayed-seen')], possible: [] }).pass).toBe(false);
  });

  it('reports a page later than 5 minutes as target missed, but still a pass if before every problem', () => {
    const v = judge({ ...base, pages: [s(320, 'OldestUnconfirmedOrder')], seen: [], possible: [s(590, 'delayed_at')] });
    expect(v.targetMet).toBe(false);
    expect(v.pass).toBe(true);
  });

  it('fails on a problem before the outage that nothing paged for, and lists false pages', () => {
    const v = judge({ ...base, pages: [s(-600, 'IntakeErrors'), s(90, 'CircuitNotClosed')], seen: [s(-1200, 'intake-error')], possible: [] });
    expect(v.falsePages).toEqual([s(-600, 'IntakeErrors')]);
    expect(v.unpagedProblemsBeforeOutage).toEqual([s(-1200, 'intake-error')]);
    expect(v.pass).toBe(false);
  });
  it('judges only from the real-time window: earlier pages and problems (compressed segments) are listed, not judged', () => {
    const windowStart = base.outageStart - 40 * 60_000; // 16:00 for an outage at 16:40
    const v = judge({
      ...base,
      windowStart,
      pages: [s(-3 * 3600, 'OldestUnconfirmedOrder'), s(90, 'CircuitNotClosed')],
      seen: [s(-3 * 3600 - 60, 'intake-error')],
      possible: [s(590, 'delayed_at')],
    });
    expect(v.falsePages).toEqual([]);
    expect(v.problemsBeforeOutage).toEqual([]);
    expect(v.beforeWindow).toEqual({ pages: [s(-3 * 3600, 'OldestUnconfirmedOrder')], problems: [s(-3 * 3600 - 60, 'intake-error')] });
    expect(v.pass).toBe(true);
    // A page before the window never covers a problem inside it.
    const w = judge({ ...base, windowStart, pages: [s(-3 * 3600, 'IntakeErrors'), s(90, 'CircuitNotClosed')], seen: [s(-600, 'intake-error')], possible: [] });
    expect(w.unpagedProblemsBeforeOutage).toEqual([s(-600, 'intake-error')]);
    expect(w.pass).toBe(false);
  });
});
