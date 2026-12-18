// Web portal (REQUIREMENTS §3): no key, no automatic retry. People click again while the page
// hangs (A8), all within 10 minutes of the first click; some double-click anyway.
import type { PlannedOrder } from '../plan.ts';
import { followStatus, isFinal, rngFor, submitOnce, writeOrder, type ClientContext } from './common.ts';

export async function runPortal(ctx: ClientContext, o: PlannedOrder): Promise<void> {
  const c = ctx.clients;
  await ctx.clock.sleepUntil(o.createdAt);
  writeOrder(ctx, o);
  const rng = rngFor(ctx, o.ref, 'portal');
  const dropRng = rngFor(ctx, o.ref, 'drop');
  const firstClick = ctx.clock.now();
  let orderNo: string | undefined;

  const first = submitOnce(ctx, o, 'send', c.portalAnswerTimeoutMs, dropRng);
  if (o.doubleClick) {
    await ctx.clock.sleep(500 + Math.floor(rng() * 1_500));
    const second = await submitOnce(ctx, o, 'reclick', c.portalAnswerTimeoutMs, dropRng);
    if (!second.dropped && second.answer.orderNo) orderNo = second.answer.orderNo;
  }
  const r1 = await first;
  if (!r1.dropped && isFinal(r1.answer)) orderNo ??= r1.answer.orderNo ?? '';

  for (let click = 2; orderNo === undefined && click <= c.portalMaxClicks; click++) {
    // The page hung or errored: the user waits a little and clicks again, within 10 minutes.
    const at = ctx.clock.now() + 5_000 + Math.floor(rng() * 25_000);
    if (at - firstClick >= 10 * 60_000) break;
    await ctx.clock.sleepUntil(at);
    const r = await submitOnce(ctx, o, 'reclick', c.portalAnswerTimeoutMs, dropRng);
    if (!r.dropped && isFinal(r.answer)) orderNo = r.answer.orderNo ?? '';
  }
  if (orderNo === undefined) {
    ctx.notes('portal-gave-up', { ref: o.ref });
    return;
  }
  if (orderNo) await followStatus(ctx, o, orderNo, o.intent === 're-entry' ? null : runPortal);
}
