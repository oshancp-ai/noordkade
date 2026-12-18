// Database side: our orders, from Postgres or a saved JSON file (fixtures).
// The query follows the Step 2 schema in docs/PLAN.md; align the column names when Step 2
// creates the migration.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { DbOrder } from './core.ts';

export function readDbFile(path: string): DbOrder[] {
  return JSON.parse(readFileSync(path, 'utf8')) as DbOrder[];
}

export async function readDbPostgres(connectionString: string): Promise<DbOrder[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query<{
      order_no: string;
      source: string;
      retailer_id: string;
      rep_id: string | null;
      client_key: string | null;
      client_ref: string | null;
      state: string;
      delayed_at: Date | null;
      held_of: string | null;
      failure_code: string | null;
    }>(
      `SELECT order_no, source, retailer_id, rep_id, client_key, client_ref, state, delayed_at, held_of, failure_code
         FROM orders`,
    );
    return rows.map((r) => ({
      orderNo: r.order_no,
      source: r.source,
      retailerId: r.retailer_id,
      repId: r.rep_id,
      clientKey: r.client_key,
      clientRef: r.client_ref,
      state: r.state,
      delayed: r.delayed_at !== null,
      heldOf: r.held_of,
      failureCode: r.failure_code,
    }));
  } finally {
    await client.end();
  }
}
