// Pure checks behind the Step 5 run summary (tested in test/run/phases.test.ts).
import type { Segment } from '../../src/config/schedule.ts';

export type ReentryPhase = 'before-replay' | 'during-drain' | 'after-drain' | 'no-replay';

/**
 * When a re-entry reached us relative to the operations replay: before it, while the replayed
 * DELAYED orders were draining (replay → no DELAYED left), or after the drain.
 */
export function reentryPhase(sentAt: number, replayAt: number | null, drainedAt: number | null): ReentryPhase {
  if (replayAt === null) return 'no-replay';
  if (sentAt < replayAt) return 'before-replay';
  if (drainedAt === null || sentAt <= drainedAt) return 'during-drain';
  return 'after-drain';
}

export function reentryPhases(reentries: Array<{ ref: string; sentAt: number }>, replayAt: number | null, drainedAt: number | null) {
  const counts: Record<ReentryPhase, number> = { 'before-replay': 0, 'during-drain': 0, 'after-drain': 0, 'no-replay': 0 };
  const list = reentries.map((r) => {
    const phase = reentryPhase(r.sentAt, replayAt, drainedAt);
    counts[phase]++;
    return { ...r, phase };
  });
  return { counts, list };
}

export interface WorkerKillReport {
  killed: { atVirtual: string };
  leased: Array<{ orderNo: string; attemptsAtKill: number; leaseUntil: string }>;
}

export interface SimOrder {
  orderNo: string;
  recordedAt: number | null;
  attempts: Array<{ n: number; at: number; outcome: string }>;
}

/**
 * Every order the killed worker held a lease on must:
 * - be sent again only after its lease ran out (never a double claim);
 * - be sent again at least once (the dead worker never stored an outcome);
 * - end finished (FULFILLED or FAILED), with at most one warehouse record (the warehouse keys
 *   records by order number, so a resend answers 409).
 */
export function verifyWorkerKill(report: WorkerKillReport, finalState: ReadonlyMap<string, string>, sim: ReadonlyMap<string, SimOrder>) {
  const killedAt = Date.parse(report.killed.atVirtual);
  const orders = report.leased.map((l) => {
    const leaseUntil = Date.parse(l.leaseUntil);
    const s = sim.get(l.orderNo);
    const after = (s?.attempts ?? []).filter((a) => a.at > killedAt);
    const firstResendAt = after.length ? Math.min(...after.map((a) => a.at)) : null;
    const state = finalState.get(l.orderNo) ?? 'MISSING';
    const recorded = s?.recordedAt != null ? 1 : 0;
    const checks = {
      resent: firstResendAt !== null,
      resentAfterLease: firstResendAt !== null && firstResendAt >= leaseUntil,
      finished: state === 'FULFILLED' || state === 'FAILED',
      recordsOk: state === 'FULFILLED' ? recorded === 1 : recorded === 0,
    };
    return {
      orderNo: l.orderNo,
      finalState: state,
      leaseUntil: l.leaseUntil,
      firstResendAtVirtual: firstResendAt === null ? null : new Date(firstResendAt).toISOString(),
      outcomesAfterKill: after.map((a) => a.outcome),
      warehouseRecords: recorded,
      ...checks,
      ok: Object.values(checks).every(Boolean),
    };
  });
  return { leased: orders.length, ok: orders.length > 0 && orders.every((o) => o.ok), orders };
}

export interface TimedThing {
  at: number; // virtual ms
}

/**
 * Timeouts per schedule segment. Outside a speed-1 segment real processing time is stretched by
 * the speed, so a timeout there may be caused only by compression (counted, not hidden).
 * - client: the load generator got no answer from intake (`no-answer`);
 * - relay: the warehouse answered (recorded, 409 or 422), yet we sent that order again: our call
 *   timed out before the answer arrived (or the worker died).
 */
export function timeoutsBySegment(segments: readonly Segment[], client: TimedThing[], relay: TimedThing[]) {
  const rows = segments.map((s) => {
    const inSeg = (t: TimedThing) => t.at >= s.virtualFrom && t.at < s.virtualTo;
    return {
      from: new Date(s.virtualFrom).toISOString(),
      to: Number.isFinite(s.virtualTo) ? new Date(s.virtualTo).toISOString() : null,
      speed: s.speed,
      clientNoAnswer: client.filter(inSeg).length,
      relayAnsweredButResent: relay.filter(inSeg).length,
      compressionOnly: s.speed !== 1,
    };
  });
  const sum = (f: (r: (typeof rows)[number]) => boolean, k: 'clientNoAnswer' | 'relayAnsweredButResent') =>
    rows.filter(f).reduce((n, r) => n + r[k], 0);
  return {
    segments: rows,
    realTime: { clientNoAnswer: sum((r) => !r.compressionOnly, 'clientNoAnswer'), relayAnsweredButResent: sum((r) => !r.compressionOnly, 'relayAnsweredButResent') },
    compressed: { clientNoAnswer: sum((r) => r.compressionOnly, 'clientNoAnswer'), relayAnsweredButResent: sum((r) => r.compressionOnly, 'relayAnsweredButResent') },
  };
}

/** Warehouse attempts that got an answer (recorded, 409, 422) and were still followed by another attempt. */
export function answeredButResent(orders: Iterable<SimOrder>, exclude: ReadonlySet<string> = new Set()): TimedThing[] {
  const out: TimedThing[] = [];
  for (const o of orders) {
    if (exclude.has(o.orderNo)) continue;
    const sorted = [...o.attempts].sort((a, b) => a.at - b.at);
    sorted.forEach((a, i) => {
      if (i < sorted.length - 1 && (a.outcome === 'recorded' || a.outcome === 'known' || a.outcome === 'rejected')) out.push({ at: a.at });
    });
  }
  return out;
}
