// Chain batches: each order in its own transaction with its own result. A temporary failure
// (after BATCH_INTERNAL_RETRIES) or reaching BATCH_DEADLINE_MS keeps what was committed and
// answers 503 for the whole batch; the chain resends the same batch and committed orders return
// their stored outcome. A temporary failure is NEVER answered as "rejected".
import type { Clock } from '../clock/index.ts';
import type { Pool } from '../db/pool.ts';
import { withTransaction } from '../db/pool.ts';
import { outcomeOf, type IntakeMetrics } from '../metrics/intake.ts';
import { rejectChainOrder, submitOrder, type BeforeCommit, type SubmitResult, type SubmitSettings } from './submit.ts';
import { runWithRetries } from './retry.ts';
import { validateBatchEnvelope, validateChainOrder, type Limits } from './validate.ts';

export interface BatchResult {
  poNumber: string | null;
  retailerId: string | null;
  outcome: 'accepted' | 'rejected';
  orderNo?: string;
  state?: string;
  reasons?: string[];
}

export interface BatchDeps {
  pool: Pool;
  clock: Clock;
  limits: Limits;
  settings: SubmitSettings;
  deadlineMs: number;
  internalRetries: number;
  log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void; error: (o: object, m: string) => void };
  beforeCommit?: BeforeCommit;
  metrics?: IntakeMetrics;
}

export type BatchAnswer =
  | { status: 200; body: { results: BatchResult[] } }
  | { status: 400; body: { error: 'VALIDATION'; reasons: string[] } }
  | { status: 503; body: { error: 'TEMPORARILY_UNAVAILABLE' } };

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

const DEADLINE: unique symbol = Symbol('deadline');

export async function handleBatch(deps: BatchDeps, body: unknown): Promise<BatchAnswer> {
  const envelope = validateBatchEnvelope(body, deps.limits);
  if (!envelope.ok) return { status: 400, body: { error: 'VALIDATION', reasons: envelope.reasons } };
  const { chainId, orders } = envelope.value;
  const started = deps.clock.now();
  const results: BatchResult[] = [];

  for (const [i, raw] of orders.entries()) {
    const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const retailerId = str(r.retailerId);
    const poNumber = str(r.poNumber);
    const clientRef = str(r.clientRef);
    const remaining = deps.deadlineMs - (deps.clock.now() - started);
    const logCtx = { chainId, index: i + 1, retailerId, clientKey: poNumber, clientRef };
    if (remaining <= 0) {
      deps.log.warn({ ...logCtx, deadlineMs: deps.deadlineMs }, 'batch deadline reached: answering 503, the chain will resend');
      return { status: 503, body: { error: 'TEMPORARILY_UNAVAILABLE' } };
    }

    const validated = validateChainOrder(raw, deps.limits);
    if (!validated.ok && (retailerId === null || poNumber === null)) {
      // No key to store the rejection under; the same answer is computed again on a resend.
      results.push({ poNumber, retailerId, outcome: 'rejected', reasons: validated.reasons });
      deps.metrics?.order('chain', 'rejected');
      continue;
    }

    const work = () =>
      withTransaction(deps.pool, (client) => {
        const now = deps.clock.now();
        return validated.ok
          ? submitOrder(
              client,
              { source: 'chain', retailerId: retailerId!, repId: null, chainId, clientKey: poNumber, clientRef, clientCreatedAt: null, lines: validated.value.lines },
              now,
              deps.settings,
              deps.beforeCommit,
            )
          : rejectChainOrder(client, retailerId!, poNumber!, raw, validated.reasons, now, deps.settings);
      });

    // Answer by the deadline even if one transaction hangs; if it commits later, the resend
    // returns its stored outcome.
    const timer = new AbortController();
    const attempt = runWithRetries(work, deps.internalRetries, (err, n) => deps.log.warn({ ...logCtx, err, attempt: n }, 'temporary failure, retrying order'));
    let result: SubmitResult | typeof DEADLINE;
    try {
      result = await Promise.race([
        attempt,
        deps.clock.sleep(remaining, timer.signal).then((): typeof DEADLINE => DEADLINE),
      ]);
    } catch (err) {
      deps.log.error({ ...logCtx, err }, 'order could not be committed: answering 503 for the batch, the chain will resend');
      return { status: 503, body: { error: 'TEMPORARILY_UNAVAILABLE' } };
    } finally {
      timer.abort();
    }
    if (result === DEADLINE) {
      attempt.catch(() => undefined);
      deps.log.warn({ ...logCtx, deadlineMs: deps.deadlineMs }, 'batch deadline reached during an order: answering 503');
      return { status: 503, body: { error: 'TEMPORARILY_UNAVAILABLE' } };
    }
    results.push(toResult(poNumber, retailerId, result));
    deps.metrics?.order('chain', outcomeOf(result));
    logOutcome(deps, logCtx, result);
  }
  return { status: 200, body: { results } };
}

function toResult(poNumber: string | null, retailerId: string | null, r: SubmitResult): BatchResult {
  if (r.kind === 'conflict' || r.kind === 'rejected') return { poNumber, retailerId, outcome: 'rejected', reasons: r.reasons };
  return { poNumber, retailerId, outcome: 'accepted', orderNo: r.order.orderNo, state: r.order.state };
}

function logOutcome(deps: BatchDeps, ctx: object, r: SubmitResult): void {
  if (r.kind === 'conflict' || r.kind === 'rejected') deps.log.info({ ...ctx, outcome: r.kind, reasons: r.reasons }, 'chain order rejected');
  else deps.log.info({ ...ctx, orderNo: r.order.orderNo, outcome: r.kind, state: r.order.state, rule: r.rule }, `chain order ${r.kind}`);
}
