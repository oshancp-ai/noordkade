// Clock-driven purge of expired rep keys (96 h). Chain keys live as long as the order is
// online (13 months); archiving is outside this assignment, so they are not purged here.
import type { Clock } from '../clock/index.ts';
import type { Pool } from '../db/pool.ts';

export async function purgeExpiredRepKeys(pool: Pool, now: number): Promise<number> {
  const res = await pool.query(`DELETE FROM idempotency_keys WHERE scope = 'rep' AND expires_at <= $1`, [new Date(now)]);
  return res.rowCount ?? 0;
}

export function startKeyPurge(
  pool: Pool,
  clock: Clock,
  intervalMs: number,
  log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void },
): () => void {
  return clock.every(intervalMs, async (tickAt) => {
    try {
      const purged = await purgeExpiredRepKeys(pool, tickAt);
      if (purged) log.info({ purged }, 'purged expired rep keys');
    } catch (err) {
      log.error({ err }, 'rep key purge failed; will try again next interval');
    }
  });
}
