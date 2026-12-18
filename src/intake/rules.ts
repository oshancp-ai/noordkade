// Intake rules 4 and 5 (docs/PLAN.md "Intake rules") as a pure decision. Called under the
// advisory lock on (retailer, content hash), with every earlier order of identical contents.
import { withinWindow } from '../config/index.ts';

export interface Candidate {
  orderNo: string;
  source: string;
  /** Scoped key of the earlier order (null for portal). */
  key: string | null;
  acceptedAt: number;
  state: string;
  delayedAt: number | null;
  fulfilledAt: number | null;
}

export interface Incoming {
  source: 'rep' | 'portal' | 'chain';
  key: string | null;
}

export interface RuleSettings {
  identicalWindowMs: number;
  reentryHoldLookbackMs: number;
}

export type Decision =
  | { kind: 'accept' }
  | { kind: 'merge'; orderNo: string; rule: '4' }
  | { kind: 'hold'; heldOf: string; rule: '5a' | '5b' | '5c' };

const FINISHED_ELSEWHERE = new Set(['FAILED', 'CLOSED_DUPLICATE']);

export function decide(incoming: Incoming, candidates: Candidate[], now: number, s: RuleSettings): Decision {
  // Rules 4 and 5 ignore earlier orders that are FAILED or CLOSED_DUPLICATE. Oldest first.
  const live = candidates.filter((c) => !FINISHED_ELSEWHERE.has(c.state)).sort((a, b) => a.acceptedAt - b.acceptedAt);
  const recent = live.filter((c) => withinWindow(c.acceptedAt, now, s.identicalWindowMs));
  const preferOriginal = (cs: Candidate[]) => cs.find((c) => c.state !== 'HELD') ?? cs[0]!;

  // Rule 4: portal (no key) - an identical order from any source in the last 10 minutes is the
  // same order (double click); return the first one.
  if (incoming.source === 'portal' && recent.length) return { kind: 'merge', orderNo: recent[0]!.orderNo, rule: '4' };

  // Rule 5a: keyed source, identical order within 10 minutes under a different key.
  if (incoming.key !== null) {
    const other = recent.filter((c) => c.key !== incoming.key);
    if (other.length) return { kind: 'hold', heldOf: preferOriginal(other).orderNo, rule: '5a' };
  }

  // Rule 5b: identical earlier order not yet fulfilled, accepted 10 minutes or more ago.
  const unfulfilled = live.filter((c) => c.state !== 'FULFILLED' && !withinWindow(c.acceptedAt, now, s.identicalWindowMs));
  if (unfulfilled.length) return { kind: 'hold', heldOf: preferOriginal(unfulfilled).orderNo, rule: '5b' };

  // Rule 5c: identical earlier order that was ever DELAYED and was fulfilled within the lookback.
  const delayedThenFulfilled = live.filter(
    (c) => c.state === 'FULFILLED' && c.delayedAt !== null && c.fulfilledAt !== null && withinWindow(c.fulfilledAt, now, s.reentryHoldLookbackMs),
  );
  if (delayedThenFulfilled.length) return { kind: 'hold', heldOf: delayedThenFulfilled.at(-1)!.orderNo, rule: '5c' };

  return { kind: 'accept' };
}
