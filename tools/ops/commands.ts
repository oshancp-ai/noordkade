// Runbook commands (operations and customer service), testable without the CLI.
import type { Clock } from '../../src/clock/index.ts';
import type { Pool } from '../../src/db/pool.ts';
import { makeDelayedDue } from '../../src/worker/store.ts';
import { lookupOrder } from '../../src/worker/warehouse-client.ts';

export interface DelayedRow {
  orderNo: string;
  source: string;
  retailerId: string;
  clientKey: string | null;
  clockStartedAt: string;
  ageMinutes: number;
  attempts: number;
  lastOutcome: string | null;
  nextAttemptAt: string | null;
}

/** DELAYED orders, oldest first: what is waiting for the warehouse and for how long. */
export async function listDelayed(pool: Pool, now: number): Promise<DelayedRow[]> {
  const { rows } = await pool.query<{
    order_no: string; source: string; retailer_id: string; client_key: string | null; started: Date;
    attempts: number | null; last_outcome: string | null; next_attempt_at: Date | null;
  }>(
    `SELECT r.order_no, r.source, r.retailer_id, r.client_key, coalesce(r.released_at, r.accepted_at) AS started,
            o.attempts, o.last_outcome, o.next_attempt_at
       FROM orders r LEFT JOIN outbox o ON o.order_no = r.order_no
      WHERE r.delayed_at IS NOT NULL AND r.state IN ('RECEIVED', 'SUBMITTING', 'RETRY_WAIT')
      ORDER BY started, r.order_no`,
  );
  return rows.map((r) => ({
    orderNo: r.order_no,
    source: r.source,
    retailerId: r.retailer_id,
    clientKey: r.client_key,
    clockStartedAt: r.started.toISOString(),
    ageMinutes: Math.floor((now - r.started.getTime()) / 60_000),
    attempts: r.attempts ?? 0,
    lastOutcome: r.last_outcome,
    nextAttemptAt: r.next_attempt_at?.toISOString() ?? null,
  }));
}

/**
 * The oldest open order that is not HELD (the one the age page is about), or null. The runbook
 * looks this one up to see whether the warehouse answers again.
 */
export async function oldestOpenOrder(pool: Pool): Promise<string | null> {
  const { rows } = await pool.query<{ order_no: string }>(
    `SELECT order_no FROM orders WHERE state IN ('RECEIVED', 'SUBMITTING', 'RETRY_WAIT')
      ORDER BY coalesce(released_at, accepted_at), order_no LIMIT 1`,
  );
  return rows[0]?.order_no ?? null;
}

/** How many orders are DELAYED and still open (the drain is done at 0). */
export async function countDelayed(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM orders WHERE delayed_at IS NOT NULL AND state IN ('RECEIVED', 'SUBMITTING', 'RETRY_WAIT')`,
  );
  return rows[0]!.n;
}

/** Force a replay: every DELAYED order is due now; the relay sends them within its budget. */
export async function replayDelayed(pool: Pool, now: number): Promise<number> {
  return makeDelayedDue(pool, now);
}

/** One warehouse lookup (diagnostics only; never part of the processing path). */
export async function lookup(warehouseUrl: string, orderNo: string, clock: Clock, timeoutMs: number) {
  return lookupOrder(warehouseUrl, orderNo, clock, timeoutMs);
}

/** Customer service: decide a HELD order through intake (same rules as the API). */
export async function decide(intakeUrl: string, orderNo: string, decision: 'release' | 'close'): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${intakeUrl}/cs/orders/${encodeURIComponent(orderNo)}/${decision}`, { method: 'POST' });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export async function listHeld(intakeUrl: string, source?: string): Promise<unknown> {
  const res = await fetch(`${intakeUrl}/cs/orders?state=HELD${source ? `&source=${source}` : ''}`);
  return res.json();
}
