import { describe, expect, it } from 'vitest';
import { OnCall, PROBE_ORDER_NO, type LookupStatus, type OnCallDeps, type PageLine } from '../../tools/oncall/actor.ts';

const T0 = Date.parse('2026-12-31T16:40:00+01:00');
const page = (at: number, over: Partial<PageLine> = {}): PageLine => ({
  receivedAtVirtual: new Date(at).toISOString(),
  status: 'firing',
  severity: 'page',
  alertname: 'CircuitNotClosed',
  ...over,
});

function harness(o: { lookups?: LookupStatus[]; delayed?: number[]; oldest?: string | null } = {}) {
  const lookups = [...(o.lookups ?? [])];
  const delayed = [...(o.delayed ?? [0])];
  const s = {
    now: T0,
    alerts: [] as PageLine[],
    looked: [] as string[],
    inFlight: 0,
    maxInFlight: 0,
    replays: 0,
    events: [] as string[],
    release: null as null | (() => void),
  };
  const deps: OnCallDeps = {
    now: () => s.now,
    pages: () => s.alerts,
    oldestOpenOrder: async () => (o.oldest === undefined ? 'NK-2026-000001' : o.oldest),
    lookup: async (orderNo) => {
      s.looked.push(orderNo);
      s.inFlight++;
      s.maxInFlight = Math.max(s.maxInFlight, s.inFlight);
      try {
        const next = lookups.shift() ?? 'timeout';
        if (next === 'timeout') await new Promise<void>((r) => (s.release = r)); // hangs until released
        return next;
      } finally {
        s.inFlight--;
      }
    },
    replay: async () => {
      s.replays++;
      return 42;
    },
    countDelayed: async () => (delayed.length > 1 ? delayed.shift()! : delayed[0]!),
    log: (event) => s.events.push(event),
  };
  return { s, actor: new OnCall(deps) };
}

describe('scripted on-call (RUNBOOK warehouse outage)', () => {
  it('does nothing without a page; warnings and resolved pages do not count', async () => {
    const { s, actor } = harness({ lookups: [200] });
    s.alerts.push(page(T0, { severity: 'warn', alertname: 'HeldRising' }), page(T0, { status: 'resolved' }));
    await actor.tick();
    expect(s.looked).toEqual([]);
    expect(s.replays).toBe(0);
    expect(actor.phase).toBe('waiting-for-page');
  });

  it('no replay while the lookup hangs or the warehouse answers 503; one replay when it answers', async () => {
    const { s, actor } = harness({ lookups: ['timeout', 503, 'error', 404], delayed: [3, 0] });
    s.alerts.push(page(T0));
    const first = actor.tick();
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
    expect(s.looked).toHaveLength(1);
    s.release!(); // our lookup timeout fires
    await first;
    expect(s.replays).toBe(0);
    await actor.tick(); // 503
    await actor.tick(); // connection error
    expect(s.replays).toBe(0);
    expect(actor.phase).toBe('confirming');
    await actor.tick(); // 404: the warehouse answers again
    expect(s.replays).toBe(1);
    expect(s.events).toEqual(['page-seen', 'lookup', 'lookup', 'lookup', 'lookup', 'replay', 'drain']);
    expect(actor.phase).toBe('draining');
    await actor.tick();
    expect(s.events.slice(-2)).toEqual(['drain', 'drained']);
    expect(actor.phase).toBe('waiting-for-page');
    expect(s.replays).toBe(1);
  });

  it('never has two lookups in flight: a tick during a hanging lookup is skipped', async () => {
    const { s, actor } = harness({ lookups: ['timeout', 200] });
    s.alerts.push(page(T0));
    const first = actor.tick();
    await new Promise((r) => setImmediate(r));
    await actor.tick();
    await actor.tick();
    expect(s.looked).toHaveLength(1);
    s.release!();
    await first;
    await actor.tick();
    expect(s.maxInFlight).toBe(1);
    expect(s.replays).toBe(1);
  });

  it('replays once per incident; a page from the same incident does not start another; a later page does', async () => {
    const { s, actor } = harness({ lookups: [503, 200, 200], delayed: [0] });
    s.alerts.push(page(T0));
    await actor.tick(); // 503: still down
    s.alerts.push(page(T0 + 10 * 60_000, { alertname: 'OrdersDelayed' })); // same incident, while confirming
    s.now = T0 + 20 * 60_000;
    await actor.tick(); // answers: replay, drained
    expect(s.replays).toBe(1);
    expect(actor.phase).toBe('waiting-for-page');
    await actor.tick();
    expect(s.replays).toBe(1);
    expect(s.looked).toHaveLength(2);
    s.alerts.push(page(T0 + 2 * 3_600_000)); // a new incident later
    s.now = T0 + 2 * 3_600_000;
    await actor.tick();
    expect(s.replays).toBe(2);
  });

  it('looks up the oldest open order, or a probe number when nothing is open', async () => {
    const a = harness({ lookups: [200], oldest: 'NK-2026-000777' });
    a.s.alerts.push(page(T0));
    await a.actor.tick();
    expect(a.s.looked).toEqual(['NK-2026-000777']);
    const b = harness({ lookups: [404], oldest: null });
    b.s.alerts.push(page(T0));
    await b.actor.tick();
    expect(b.s.looked).toEqual([PROBE_ORDER_NO]);
    expect(b.s.replays).toBe(1);
  });
});
