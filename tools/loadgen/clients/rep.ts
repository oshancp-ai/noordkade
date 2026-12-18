// Reps' tablet app (REQUIREMENTS §3): key = tablet order ID, kept on every resend. Waits 15 s for
// an answer, then retries every minute until it gets one, for up to 3 days. An error response
// counts as no answer (A6). Offline orders replay later with the rep's creation time.
import type { AttemptKind } from '../ledger.ts';
import type { PlannedOrder } from '../plan.ts';
import { followStatus, isFinal, rngFor, submitOnce, writeOrder, type ClientContext } from './common.ts';

/** Send until a final answer arrives (or give up after repGiveUpMs). Returns the order number if accepted. */
async function sendUntilAnswered(ctx: ClientContext, o: PlannedOrder, firstKind: AttemptKind, forceDropFirst: boolean): Promise<{ orderNo?: string; answered: boolean }> {
  const c = ctx.clients;
  const dropRng = rngFor(ctx, o.ref, `drop:${firstKind}`);
  const start = ctx.clock.now();
  for (let i = 0; ; i++) {
    if (ctx.clock.now() - start > c.repGiveUpMs) {
      ctx.notes('rep-gave-up', { ref: o.ref });
      return { answered: false };
    }
    const kind: AttemptKind = i === 0 ? firstKind : 'retry';
    const { answer, dropped } = await submitOnce(ctx, o, kind, c.repFirstWaitMs, dropRng, i === 0 && forceDropFirst);
    if (!dropped && isFinal(answer)) return { answered: true, ...(answer.orderNo ? { orderNo: answer.orderNo } : {}) };
    if (i === 0 && forceDropFirst && dropped) return { answered: false }; // tablet went offline after losing the answer
    await ctx.clock.sleepUntil(start + c.repFirstWaitMs + i * c.repRetryIntervalMs);
  }
}

export async function runRep(ctx: ClientContext, o: PlannedOrder): Promise<void> {
  await ctx.clock.sleepUntil(o.createdAt);
  writeOrder(ctx, o);
  if (o.offline) await ctx.clock.sleepUntil(o.sendAt);

  let result = await sendUntilAnswered(ctx, o, o.offline ? 'replay' : 'send', !!o.lostResponseReplayAt);
  if (o.lostResponseReplayAt && !result.answered) {
    // The answer was lost and the tablet went offline; it replays the same order (same key) later.
    await ctx.clock.sleepUntil(o.lostResponseReplayAt);
    result = await sendUntilAnswered(ctx, o, 'replay', false);
  }
  if (result.orderNo) await followStatus(ctx, o, result.orderNo, o.intent === 're-entry' ? null : runRep);
}
