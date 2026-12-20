// The relay's database side: claim one due outbox row with a lease (FOR UPDATE SKIP LOCKED),
// and record what the warehouse answered. Every time is passed in from src/clock.
import type { Pool } from '../db/pool.ts';
import { withTransaction } from '../db/pool.ts';
import type { WarehouseLine } from './warehouse-client.ts';

const IN_FLIGHT = `('RECEIVED', 'SUBMITTING', 'RETRY_WAIT')`;

export interface Claimed {
  orderNo: string;
  retailerId: string;
  clientKey: string | null;
  clientRef: string | null;
  attempts: number;
  delayed: boolean;
  lines: WarehouseLine[];
}

/**
 * Claim the oldest due row: next attempt due and no live lease (an expired lease is reclaimed).
 * Sets the lease, counts the attempt and marks the order SUBMITTING, in one transaction.
 */
export async function claimNext(pool: Pool, now: number, workerId: string, leaseMs: number): Promise<Claimed | null> {
  return withTransaction(pool, async (client) => {
    const due = await client.query<{ order_no: string }>(
      `SELECT order_no FROM outbox
        WHERE done_at IS NULL AND next_attempt_at <= $1 AND (lease_until IS NULL OR lease_until <= $1)
        ORDER BY priority_at, order_no
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      [new Date(now)],
    );
    const orderNo = due.rows[0]?.order_no;
    if (!orderNo) return null;
    const leased = await client.query<{ attempts: number }>(
      `UPDATE outbox SET lease_until = $2, lease_owner = $3, attempts = attempts + 1 WHERE order_no = $1 RETURNING attempts`,
      [orderNo, new Date(now + leaseMs), workerId],
    );
    const order = await client.query<{ retailer_id: string; client_key: string | null; client_ref: string | null; delayed_at: Date | null }>(
      `UPDATE orders SET state = 'SUBMITTING' WHERE order_no = $1 AND state IN ${IN_FLIGHT}
       RETURNING retailer_id, client_key, client_ref, delayed_at`,
      [orderNo],
    );
    const row = order.rows[0];
    if (!row) {
      // The order is no longer on its way (should not happen: both change in one transaction).
      await client.query(`UPDATE outbox SET done_at = $2, last_outcome = 'not-in-flight', lease_until = NULL, lease_owner = NULL WHERE order_no = $1`, [orderNo, new Date(now)]);
      return null;
    }
    const lines = await client.query<{ product_code: string; quantity: string; unit_price: string; promotion_code: string | null }>(
      `SELECT product_code, quantity::text, unit_price::text, promotion_code FROM order_lines WHERE order_no = $1 ORDER BY line_no`,
      [orderNo],
    );
    return {
      orderNo,
      retailerId: row.retailer_id,
      clientKey: row.client_key,
      clientRef: row.client_ref,
      attempts: leased.rows[0]!.attempts,
      delayed: row.delayed_at !== null,
      lines: lines.rows.map((l) => ({ productCode: l.product_code, quantity: Number(l.quantity), unitPrice: l.unit_price, promotionCode: l.promotion_code })),
    };
  });
}

/** 2xx or 409: the warehouse has the order. Recorded whoever holds the lease now. */
export async function recordFulfilled(pool: Pool, orderNo: string, now: number, outcome: string): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE orders SET state = 'FULFILLED', fulfilled_at = $2 WHERE order_no = $1 AND state IN ${IN_FLIGHT}`,
      [orderNo, new Date(now)],
    );
    await finishRow(client, orderNo, now, outcome);
    return (res.rowCount ?? 0) > 0;
  });
}

/** 422: finished, FAILED with the warehouse's reason; never retried. */
export async function recordFailed(pool: Pool, orderNo: string, now: number, code: string, text: string): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE orders SET state = 'FAILED', failure_code = $2, failure_text = $3 WHERE order_no = $1 AND state IN ${IN_FLIGHT}`,
      [orderNo, code, text],
    );
    await finishRow(client, orderNo, now, `422 ${code}`);
    return (res.rowCount ?? 0) > 0;
  });
}

async function finishRow(client: { query: Pool['query'] }, orderNo: string, now: number, outcome: string): Promise<void> {
  await client.query(
    `UPDATE outbox SET done_at = $2, last_outcome = $3, lease_until = NULL, lease_owner = NULL WHERE order_no = $1 AND done_at IS NULL`,
    [orderNo, new Date(now), outcome],
  );
}

/**
 * 503, timeout or 429: try again later with the same order number. Only the lease owner may
 * reschedule (another replica may have reclaimed an expired lease and be calling right now).
 */
export async function recordRetry(pool: Pool, orderNo: string, workerId: string, now: number, delayMs: number, outcome: string): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE outbox SET next_attempt_at = $3, last_outcome = $4, lease_until = NULL, lease_owner = NULL
        WHERE order_no = $1 AND lease_owner = $2 AND done_at IS NULL`,
      [orderNo, workerId, new Date(now + delayMs), outcome],
    );
    if (!res.rowCount) return false;
    await client.query(`UPDATE orders SET state = 'RETRY_WAIT' WHERE order_no = $1 AND state = 'SUBMITTING'`, [orderNo]);
    return true;
  });
}

/** Earliest moment something may become claimable (next due row or lease expiry), or null. */
export async function nextDueAt(pool: Pool, now: number): Promise<number | null> {
  const { rows } = await pool.query<{ at: Date | null }>(
    `SELECT min(CASE WHEN lease_until IS NOT NULL AND lease_until > $1 THEN lease_until ELSE next_attempt_at END) AS at
       FROM outbox WHERE done_at IS NULL`,
    [new Date(now)],
  );
  return rows[0]?.at ? rows[0].at.getTime() : null;
}

/** DELAYED orders become due now: when the circuit closes, or when operations forces a replay. */
export async function makeDelayedDue(pool: Pool, now: number): Promise<number> {
  return withTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE outbox o SET next_attempt_at = $1
         FROM orders r
        WHERE r.order_no = o.order_no AND o.done_at IS NULL AND o.next_attempt_at > $1
          AND r.delayed_at IS NOT NULL AND r.state IN ${IN_FLIGHT}`,
      [new Date(now)],
    );
    await client.query(`SELECT pg_notify('outbox_due', '')`);
    return res.rowCount ?? 0;
  });
}
