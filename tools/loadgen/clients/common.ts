// Shared client machinery: context, answer normalisation, ledger writes, status following
// and re-entries on DELAYED.
import type { ClientBehaviourConfig, LoadProfileConfig } from '../../../src/config/index.ts';
import { realNow, type Clock } from '../../../src/clock/index.ts';
import { childRng, type Rng } from '../../../sim/random.ts';
import type { Answer, AttemptKind, Ledger } from '../ledger.ts';
import type { PlannedOrder } from '../plan.ts';
import type { IntakeTransport, RawResponse } from '../transport.ts';

export interface ClientContext {
  clock: Clock;
  transport: IntakeTransport;
  ledger: Ledger;
  clients: ClientBehaviourConfig;
  load: LoadProfileConfig;
  seed: number;
  /** Start another client task (re-entry, correction) and keep the run alive until it ends. */
  spawn: (task: () => Promise<void>) => void;
  /** Clients that kept running at the end (e.g. still waiting): for the run summary. */
  notes: (name: string, detail?: Record<string, unknown>) => void;
  /**
   * A problem a rep or retailer can see (Step 4 detection evidence). When set, clients also check
   * each accepted order once, phoneAfterMs after its 202, as a retailer about to phone would.
   */
  problem?: (kind: ProblemKind, detail: Record<string, unknown>) => void;
}

export type ProblemKind = 'intake-error' | 'delayed-seen' | 'unfulfilled-15m';

/** States that are not a reason to phone: finished, or visibly with customer service. */
const NOT_A_PROBLEM_AT_15 = new Set(['FULFILLED', 'FAILED', 'CLOSED_DUPLICATE', 'HELD']);
const watched = new WeakMap<ClientContext, Set<string>>();

/** An answer that is an intake error to the user (5xx, other error, no answer). */
export function noteIfIntakeError(ctx: ClientContext, ref: string, answer: Answer, what: string): void {
  if (answer.outcome === 'unavailable' || answer.outcome === 'error' || answer.outcome === 'no-answer') {
    ctx.problem?.('intake-error', { ref, what, httpStatus: answer.httpStatus, outcome: answer.outcome });
  }
}

/** Once per logical order: look at it phoneAfterMs after the 202 the client saw. */
export function watchUnconfirmed(ctx: ClientContext, ref: string, orderNo: string, answeredAt: number): void {
  if (!ctx.problem) return;
  let seen = watched.get(ctx);
  if (!seen) watched.set(ctx, (seen = new Set()));
  if (seen.has(ref)) return;
  seen.add(ref);
  ctx.spawn(async () => {
    await ctx.clock.sleepUntil(answeredAt + ctx.clients.phoneAfterMs);
    let state: string | undefined;
    try {
      const res = await ctx.transport.getOrder(orderNo, ctx.clock.timeoutSignal(ctx.clients.repFirstWaitMs));
      state = res.status === 200 ? (res.body as { state?: string }).state : undefined;
      if (res.status >= 500) ctx.problem?.('intake-error', { ref, orderNo, what: 'status', httpStatus: res.status });
    } catch {
      ctx.problem?.('intake-error', { ref, orderNo, what: 'status', outcome: 'no-answer' });
    }
    if (state !== undefined && !NOT_A_PROBLEM_AT_15.has(state)) {
      ctx.problem?.('unfulfilled-15m', { ref, orderNo, state, acceptedSeenAtVirtual: new Date(answeredAt).toISOString() });
    }
  });
}

const attemptCounters = new WeakMap<ClientContext, Map<string, number>>();

export function nextAttemptNo(ctx: ClientContext, ref: string): number {
  let m = attemptCounters.get(ctx);
  if (!m) attemptCounters.set(ctx, (m = new Map()));
  const n = (m.get(ref) ?? 0) + 1;
  m.set(ref, n);
  return n;
}

/** Deterministic per-order random stream, independent of how tasks interleave. */
export function rngFor(ctx: ClientContext, ref: string, label: string): Rng {
  return childRng(ctx.seed, `${ref}:${label}`);
}

export function writeOrder(ctx: ClientContext, o: PlannedOrder): void {
  ctx.ledger.write({
    type: 'order',
    ref: o.ref,
    source: o.source,
    intent: o.intent,
    expected: o.expected,
    retailerId: o.retailerId,
    ...(o.repId ? { repId: o.repId } : {}),
    ...(o.chainId ? { chainId: o.chainId } : {}),
    ...(o.clientKey ? { clientKey: o.clientKey } : {}),
    ...(o.relatedRef ? { relatedRef: o.relatedRef } : {}),
    createdAtVirtual: o.createdAt,
    lines: o.lines.length,
    ...(o.plantedFault ? { plantedFault: o.plantedFault } : {}),
  });
}

export function normaliseSingle(res: RawResponse): Answer {
  const body = (res.body ?? {}) as { orderNo?: string; state?: string; reasons?: string[] };
  const base = { httpStatus: res.status };
  if (res.status === 202) return { ...base, outcome: 'accepted', ...(body.orderNo ? { orderNo: body.orderNo } : {}), ...(body.state ? { state: body.state } : {}) };
  if (res.status === 400) return { ...base, outcome: 'rejected', reasons: body.reasons ?? [] };
  if (res.status === 409) return { ...base, outcome: 'conflict', ...(body.orderNo ? { orderNo: body.orderNo } : {}), reasons: body.reasons ?? [] };
  if (res.status === 503) return { ...base, outcome: 'unavailable' };
  return { ...base, outcome: 'error' };
}

export const NO_ANSWER: Answer = { httpStatus: null, outcome: 'no-answer' };

/** An answer the client acts on (A6: an error response is treated like no answer). */
export function isFinal(a: Answer): boolean {
  return a.outcome === 'accepted' || a.outcome === 'rejected' || a.outcome === 'conflict';
}

export function recordAttempt(
  ctx: ClientContext,
  ref: string,
  kind: AttemptKind,
  sentAtVirtual: number,
  sentAtReal: number,
  answer: Answer,
  dropped: boolean,
  batchId?: string,
): void {
  ctx.ledger.write({
    type: 'attempt',
    ref,
    attemptNo: nextAttemptNo(ctx, ref),
    kind,
    ...(batchId ? { batchId } : {}),
    sentAtVirtual,
    sentAtReal,
    answer,
    answeredAtVirtual: ctx.clock.now(),
    ...(dropped ? { droppedByClient: true } : {}),
  });
}

/** One single-order submission with the client's own (virtual) timeout. */
export async function submitOnce(
  ctx: ClientContext,
  o: PlannedOrder,
  kind: AttemptKind,
  timeoutMs: number,
  dropRng: Rng,
  forceDrop = false,
): Promise<{ answer: Answer; dropped: boolean }> {
  const sentAtVirtual = ctx.clock.now();
  const sentAtReal = realNow();
  let answer: Answer;
  try {
    const res = await ctx.transport.submitOrder(
      {
        source: o.source as 'rep' | 'portal',
        retailerId: o.retailerId,
        ...(o.repId ? { repId: o.repId, tabletOrderId: o.clientKey!, clientCreatedAt: new Date(o.createdAt).toISOString() } : {}),
        lines: o.lines,
      },
      o.ref,
      ctx.clock.timeoutSignal(timeoutMs),
    );
    answer = normaliseSingle(res);
  } catch {
    answer = NO_ANSWER;
  }
  const dropped = answer.httpStatus !== null && (forceDrop || dropRng() < ctx.load.dropResponseRate);
  recordAttempt(ctx, o.ref, kind, sentAtVirtual, sentAtReal, answer, dropped);
  noteIfIntakeError(ctx, o.ref, answer, 'order');
  if (!dropped && answer.outcome === 'accepted' && answer.orderNo) watchUnconfirmed(ctx, o.ref, answer.orderNo, ctx.clock.now());
  return { answer, dropped };
}

const TERMINAL = new Set(['FULFILLED', 'FAILED', 'CLOSED_DUPLICATE']);

/**
 * The rep or retailer looks at the order now and then. On seeing DELAYED, some re-enter the same
 * contents as a new order (the behaviour the hold rule exists for).
 */
export async function followStatus(
  ctx: ClientContext,
  o: PlannedOrder,
  orderNo: string,
  reenter: ((ctx: ClientContext, copy: PlannedOrder) => Promise<void>) | null,
): Promise<void> {
  const rng = rngFor(ctx, o.ref, 'status');
  const until = ctx.clock.now() + ctx.clients.statusFollowMs;
  let last = '';
  let reentered = false;
  while (ctx.clock.now() < until) {
    await ctx.clock.sleep(ctx.clients.statusPollIntervalMs);
    let state: string | undefined;
    try {
      const res = await ctx.transport.getOrder(orderNo, ctx.clock.timeoutSignal(ctx.clients.repFirstWaitMs));
      state = res.status === 200 ? (res.body as { state?: string }).state : undefined;
      if (res.status >= 500) ctx.problem?.('intake-error', { ref: o.ref, orderNo, what: 'status', httpStatus: res.status });
    } catch {
      state = undefined;
      ctx.problem?.('intake-error', { ref: o.ref, orderNo, what: 'status', outcome: 'no-answer' });
    }
    if (!state) continue;
    if (state !== last) {
      ctx.ledger.write({ type: 'status', ref: o.ref, orderNo, state, delayed: state === 'DELAYED', atVirtual: ctx.clock.now() });
      if (state === 'DELAYED') {
        // Any change to DELAYED (it usually follows ACCEPTED), not only DELAYED as the first look.
        ctx.notes('first-delayed-seen', { ref: o.ref, orderNo });
        ctx.problem?.('delayed-seen', { ref: o.ref, orderNo });
      }
      last = state;
    }
    if (TERMINAL.has(state)) return;
    if (state === 'DELAYED' && reenter && !reentered && rng() < ctx.load.reentryRate) {
      reentered = true;
      const copy = reentryOf(o);
      ctx.spawn(async () => {
        await ctx.clock.sleep(Math.floor(rng() * 5 * 60_000));
        copy.createdAt = ctx.clock.now();
        copy.sendAt = copy.createdAt;
        await reenter(ctx, copy);
      });
    }
  }
}

/** A re-entry: identical contents, a new logical order; rep gets a new tablet order ID. */
export function reentryOf(original: PlannedOrder): PlannedOrder {
  return {
    ref: `${original.ref}-R`,
    source: original.source,
    intent: 're-entry',
    expected: 'close-duplicate',
    retailerId: original.retailerId,
    ...(original.repId ? { repId: original.repId, clientKey: `${original.clientKey}-R` } : {}),
    relatedRef: original.ref,
    createdAt: 0,
    sendAt: 0,
    lines: original.lines.map((l) => ({ ...l })),
  };
}
