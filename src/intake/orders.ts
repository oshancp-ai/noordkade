// Order rows as the status endpoints show them, and the read queries behind them.
import type { Pool, PoolClient } from '../db/pool.ts';
import { apiState, statusText, type ApiState } from '../status/index.ts';

export interface OrderRow {
  order_no: string;
  source: string;
  retailer_id: string;
  rep_id: string | null;
  client_key: string | null;
  client_ref: string | null;
  state: string;
  accepted_at: Date;
  delayed_at: Date | null;
  fulfilled_at: Date | null;
  held_of: string | null;
  failure_code: string | null;
  failure_text: string | null;
}

export interface OrderView {
  orderNo: string;
  state: ApiState;
  statusText: string;
  source: string;
  retailerId: string;
  acceptedAt: string;
  fulfilledAt?: string;
  heldOf?: string;
  failure?: { code: string | null; text: string | null };
}

export const ORDER_COLUMNS =
  'order_no, source, retailer_id, rep_id, client_key, client_ref, state, accepted_at, delayed_at, fulfilled_at, held_of, failure_code, failure_text';

export function toView(r: OrderRow): OrderView {
  const state = apiState(r.state, r.delayed_at !== null);
  return {
    orderNo: r.order_no,
    state,
    statusText: statusText(state, { heldOf: r.held_of, failureText: r.failure_text }),
    source: r.source,
    retailerId: r.retailer_id,
    acceptedAt: r.accepted_at.toISOString(),
    ...(r.fulfilled_at ? { fulfilledAt: r.fulfilled_at.toISOString() } : {}),
    ...(r.held_of ? { heldOf: r.held_of } : {}),
    ...(r.state === 'FAILED' ? { failure: { code: r.failure_code, text: r.failure_text } } : {}),
  };
}

export async function getOrder(db: Pool | PoolClient, orderNo: string): Promise<OrderView | null> {
  const { rows } = await db.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders WHERE order_no = $1`, [orderNo]);
  return rows[0] ? toView(rows[0]) : null;
}

export async function listOrders(db: Pool, by: { retailer?: string; rep?: string }, limit: number): Promise<OrderView[]> {
  const [column, value] = by.retailer !== undefined ? ['retailer_id', by.retailer] : ['rep_id', by.rep];
  const { rows } = await db.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE ${column} = $1 ORDER BY accepted_at DESC, order_no DESC LIMIT $2`,
    [value, limit],
  );
  return rows.map(toView);
}

export type CsList = 'FAILED' | 'HELD' | 'DELAYED';

/** Customer-service work lists, oldest first. DELAYED is read-only (for answering calls). */
export async function customerServiceList(db: Pool, list: CsList, source: string | undefined, limit: number) {
  const where =
    list === 'DELAYED'
      ? `delayed_at IS NOT NULL AND state IN ('RECEIVED', 'SUBMITTING', 'RETRY_WAIT')`
      : `state = '${list}'`;
  const params: unknown[] = [limit];
  let sourceClause = '';
  if (source !== undefined) {
    params.push(source);
    sourceClause = ` AND source = $2`;
  }
  const { rows } = await db.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE ${where}${sourceClause} ORDER BY accepted_at, order_no LIMIT $1`,
    params,
  );
  return rows.map((r) => ({ ...toView(r), repId: r.rep_id, clientKey: r.client_key, clientRef: r.client_ref }));
}
