// The DELAYED flag: an order still on its way to the warehouse DELAYED_AFTER_MS after its clock
// started (accepted_at, or released_at for a released HELD order) is flagged. Its status text
// changes; retries continue. Runs in every relay replica (idempotent).
import type { Clock } from '../clock/index.ts';
import type { Pool } from '../db/pool.ts';

export async function flagDelayed(pool: Pool, now: number, delayedAfterMs: number): Promise<Array<{ orderNo: string; clientKey: string | null; clientRef: string | null }>> {
  const { rows } = await pool.query<{ order_no: string; client_key: string | null; client_ref: string | null }>(
    `UPDATE orders SET delayed_at = $1
      WHERE delayed_at IS NULL AND state IN ('RECEIVED', 'SUBMITTING', 'RETRY_WAIT')
        AND coalesce(released_at, accepted_at) <= $2
      RETURNING order_no, client_key, client_ref`,
    [new Date(now), new Date(now - delayedAfterMs)],
  );
  return rows.map((r) => ({ orderNo: r.order_no, clientKey: r.client_key, clientRef: r.client_ref }));
}

export function startDelayedSweep(
  pool: Pool,
  clock: Clock,
  intervalMs: number,
  delayedAfterMs: number,
  log: { warn: (o: object, m: string) => void; error: (o: object, m: string) => void },
): () => void {
  return clock.every(intervalMs, async (tickAt) => {
    try {
      for (const o of await flagDelayed(pool, tickAt, delayedAfterMs)) log.warn(o, 'order DELAYED: not fulfilled 10 minutes after its clock started');
    } catch (err) {
      log.error({ err }, 'DELAYED sweep failed; will try again next interval');
    }
  });
}
