// Gauges read from the database, refreshed on each scrape of intake's /metrics (one statement,
// so one snapshot: intake and the relay change order and outbox rows in one transaction, so a
// correct database never shows a violation here). Only open orders are scanned (partial indexes).
import { Gauge, type Registry } from 'prom-client';
import type { Clock } from '../clock/index.ts';
import { withTransaction, type Pool } from '../db/pool.ts';

const OPEN = `('RECEIVED', 'SUBMITTING', 'RETRY_WAIT', 'HELD')`;
const FINISHED = `('FULFILLED', 'FAILED', 'CLOSED_DUPLICATE')`;

export const SNAPSHOT_SQL = `
WITH open AS (
  SELECT order_no, state, delayed_at, coalesce(released_at, accepted_at) AS clock_at
    FROM orders WHERE state IN ${OPEN}
)
SELECT
  (SELECT min(clock_at) FROM open WHERE state <> 'HELD') AS oldest,
  (SELECT count(*) FROM open WHERE state <> 'HELD' AND delayed_at IS NULL)::int AS accepted,
  (SELECT count(*) FROM open WHERE state <> 'HELD' AND delayed_at IS NOT NULL)::int AS delayed,
  (SELECT count(*) FROM open WHERE state = 'HELD')::int AS held,
  (SELECT count(*) FROM open o WHERE o.state <> 'HELD'
      AND NOT EXISTS (SELECT 1 FROM outbox b WHERE b.order_no = o.order_no AND b.done_at IS NULL))::int AS open_without_outbox,
  (SELECT count(*) FROM open o WHERE o.state = 'HELD'
      AND EXISTS (SELECT 1 FROM outbox b WHERE b.order_no = o.order_no AND b.done_at IS NULL))::int AS held_with_outbox,
  (SELECT count(*) FROM outbox b JOIN orders r ON r.order_no = b.order_no
    WHERE b.done_at IS NULL AND r.state IN ${FINISHED})::int AS finished_with_outbox`;

export interface DbSnapshot {
  oldest: Date | null;
  accepted: number;
  delayed: number;
  held: number;
  open_without_outbox: number;
  held_with_outbox: number;
  finished_with_outbox: number;
}

export async function readSnapshot(pool: Pool, timeoutMs: number): Promise<DbSnapshot> {
  return withTransaction(pool, async (client) => {
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
    const { rows } = await client.query<DbSnapshot>(SNAPSHOT_SQL);
    return rows[0]!;
  });
}

export interface DbGauges {
  /** Re-read the database; call before rendering /metrics. Never throws. */
  refresh(): Promise<boolean>;
}

export function dbGauges(registry: Registry, pool: Pool, clock: Pick<Clock, 'now'>, timeoutMs: number): DbGauges {
  const oldest = new Gauge({
    name: 'nk_oldest_unconfirmed_age_seconds',
    help: 'Age in VIRTUAL seconds of the oldest open order that is not HELD, from accepted_at (released_at for a released HELD order); 0 when none',
    registers: [registry],
  });
  const open = new Gauge({
    name: 'nk_orders_open',
    help: 'Open orders: ACCEPTED (on its way, not yet DELAYED), DELAYED (flag set, still retried), HELD (waiting for customer service)',
    labelNames: ['state'],
    registers: [registry],
  });
  const invariant = new Gauge({
    name: 'nk_invariant_violations',
    help: 'Orders in no valid state: open without an open outbox row, HELD with one, or finished with one. Must be 0',
    labelNames: ['kind'],
    registers: [registry],
  });
  const ok = new Gauge({ name: 'nk_db_gauges_ok', help: '1 if the last scrape could read the database gauges', registers: [registry] });
  const vtime = new Gauge({ name: 'nk_virtual_time_seconds', help: 'Virtual time of the shared run clock, epoch seconds', registers: [registry] });

  return {
    async refresh() {
      const now = clock.now();
      vtime.set(now / 1000);
      try {
        const s = await readSnapshot(pool, timeoutMs);
        oldest.set(s.oldest ? Math.max(0, (now - s.oldest.getTime()) / 1000) : 0);
        open.set({ state: 'ACCEPTED' }, s.accepted);
        open.set({ state: 'DELAYED' }, s.delayed);
        open.set({ state: 'HELD' }, s.held);
        invariant.set({ kind: 'open_without_outbox' }, s.open_without_outbox);
        invariant.set({ kind: 'held_with_outbox' }, s.held_with_outbox);
        invariant.set({ kind: 'finished_with_outbox' }, s.finished_with_outbox);
        ok.set(1);
        return true;
      } catch {
        // No stale values: drop them (NaN for the unlabelled gauge), and say so (nk_db_gauges_ok 0).
        oldest.set(Number.NaN);
        open.reset();
        invariant.reset();
        ok.set(0);
        return false;
      }
    },
  };
}
