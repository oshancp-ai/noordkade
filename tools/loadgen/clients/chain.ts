// Chain integration (REQUIREMENTS §3): one request per batch. No answer within 30 s, or an error
// response, -> resend the SAME batch, up to 3 times, 2 minutes apart. Later, chain staff resend
// it manually (A9). A rejected order is corrected and sent with a new PO number.
import { realNow } from '../../../src/clock/index.ts';
import type { Answer, AttemptKind } from '../ledger.ts';
import type { PlannedBatch, PlannedOrder } from '../plan.ts';
import type { BatchRequest } from '../transport.ts';
import { NO_ANSWER, noteIfIntakeError, recordAttempt, rngFor, watchUnconfirmed, writeOrder, type ClientContext } from './common.ts';

interface BatchResult {
  poNumber?: string;
  retailerId?: string;
  outcome?: string;
  orderNo?: string;
  state?: string;
  reasons?: string[];
}

const MANUAL_RESENDS = 3;
const MANUAL_RESEND_SPACING_MS = 3_600_000;

/** Attempt times relative to the first send: 0, +2, +4, +6 min, then manual resends. */
export function chainAttemptSchedule(ctx: ClientContext): Array<{ offsetMs: number; kind: AttemptKind }> {
  const c = ctx.clients;
  const out: Array<{ offsetMs: number; kind: AttemptKind }> = [{ offsetMs: 0, kind: 'send' }];
  for (let i = 1; i <= c.chainResends; i++) out.push({ offsetMs: i * c.chainResendIntervalMs, kind: 'resend' });
  for (let i = 0; i < MANUAL_RESENDS; i++) out.push({ offsetMs: c.chainManualResendDelayMs + i * MANUAL_RESEND_SPACING_MS, kind: 'manual-resend' });
  return out;
}

export async function runChainBatch(
  ctx: ClientContext,
  batch: PlannedBatch,
  orders: PlannedOrder[],
  corrections: Map<string, PlannedOrder>,
): Promise<void> {
  await ctx.clock.sleepUntil(batch.sendAt);
  for (const o of orders) writeOrder(ctx, o);
  const request: BatchRequest = {
    chainId: batch.chainId,
    orders: orders.map((o) => ({ retailerId: o.retailerId, poNumber: o.clientKey!, clientRef: o.ref, lines: o.lines })),
  };
  const dropRng = rngFor(ctx, batch.batchId, 'drop');
  const first = ctx.clock.now();

  for (const step of chainAttemptSchedule(ctx)) {
    await ctx.clock.sleepUntil(first + step.offsetMs);
    const sentAtVirtual = ctx.clock.now();
    const sentAtReal = realNow();
    let status: number | null = null;
    let results: BatchResult[] | null = null;
    try {
      const res = await ctx.transport.submitBatch(request, ctx.clock.timeoutSignal(ctx.clients.chainAnswerTimeoutMs));
      status = res.status;
      const body = res.body as { results?: BatchResult[] } | null;
      if (res.status === 200 && Array.isArray(body?.results)) results = body.results;
    } catch {
      status = null;
    }
    const dropped = status !== null && dropRng() < ctx.load.dropResponseRate;

    orders.forEach((o, i) => {
      let answer: Answer;
      if (status === null) answer = NO_ANSWER;
      else if (results) {
        const r = results[i] ?? {};
        answer =
          r.outcome === 'accepted'
            ? { httpStatus: status, outcome: 'accepted', ...(r.orderNo ? { orderNo: r.orderNo } : {}), ...(r.state ? { state: r.state } : {}) }
            : { httpStatus: status, outcome: 'rejected', reasons: r.reasons ?? [] };
      } else answer = { httpStatus: status, outcome: status === 503 ? 'unavailable' : 'error' };
      recordAttempt(ctx, o.ref, step.kind, sentAtVirtual, sentAtReal, answer, dropped, batch.batchId);
      if (i === 0) noteIfIntakeError(ctx, `batch:${batch.batchId}`, answer, 'batch');
      // Chain retailers see status only through customer service, but they phone at 15 min too.
      if (!dropped && answer.outcome === 'accepted' && answer.orderNo) watchUnconfirmed(ctx, o.ref, answer.orderNo, ctx.clock.now());
    });

    if (results && !dropped) {
      orders.forEach((o, i) => {
        const correction = o.correctionRef ? corrections.get(o.correctionRef) : undefined;
        if (results![i]?.outcome === 'rejected' && correction) {
          ctx.spawn(async () => {
            correction.createdAt = ctx.clock.now() + ctx.load.correctionDelayMs;
            correction.sendAt = correction.createdAt;
            const b: PlannedBatch = { batchId: `${batch.batchId}-C-${o.ref}`, chainId: batch.chainId, sendAt: correction.sendAt, refs: [correction.ref] };
            await runChainBatch(ctx, b, [correction], corrections);
          });
        }
      });
      return;
    }
  }
  ctx.notes('chain-gave-up', { batchId: batch.batchId });
}
