// Customer service decides HELD orders (after phoning the rep or retailer):
//   release -> the order goes to the warehouse (RECEIVED + outbox row, in one transaction);
//              its clock (DELAYED, order age) starts now (released_at).
//   close   -> CLOSED_DUPLICATE: a repeat of heldOf, which is being delivered; never sent.
// Both lock the order row; only a HELD order can be decided, so a release racing a close has
// exactly one winner.
import type { Pool } from '../db/pool.ts';
import { withTransaction } from '../db/pool.ts';
import { getOrder, type OrderView } from './orders.ts';
import { notifyOutbox } from './submit.ts';

export type Decision = 'release' | 'close';
export type DecideResult = { ok: true; order: OrderView } | { ok: false; status: 404 | 409; reason: string };

export async function decideHeld(pool: Pool, orderNo: string, decision: Decision, now: number): Promise<DecideResult> {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ state: string }>(`SELECT state FROM orders WHERE order_no = $1 FOR UPDATE`, [orderNo]);
    const row = rows[0];
    if (!row) return { ok: false, status: 404, reason: `order ${orderNo} not found` };
    if (row.state !== 'HELD') return { ok: false, status: 409, reason: `order ${orderNo} is ${row.state}, not HELD` };
    if (decision === 'release') {
      await client.query(`UPDATE orders SET state = 'RECEIVED', released_at = $2 WHERE order_no = $1`, [orderNo, new Date(now)]);
      await client.query(
        `INSERT INTO outbox (order_no, created_at, next_attempt_at, priority_at) VALUES ($1, $2, $2, $2)`,
        [orderNo, new Date(now)],
      );
      await notifyOutbox(client);
    } else {
      await client.query(`UPDATE orders SET state = 'CLOSED_DUPLICATE', closed_at = $2 WHERE order_no = $1`, [orderNo, new Date(now)]);
    }
    return { ok: true, order: (await getOrder(client, orderNo))! };
  });
}
