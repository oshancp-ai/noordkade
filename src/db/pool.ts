// Postgres pool and a transaction helper. One client per transaction (node-postgres rule).
import pg from 'pg';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export interface Logger {
  error: (obj: object, msg?: string) => void;
}

export function createPool(connectionString: string, max: number, log?: Logger): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  // An idle client can fail when Postgres restarts; without a listener that would crash the process.
  pool.on('error', (err) => log?.error({ err }, 'idle database client failed'));
  return pool;
}

export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true; // connection is gone: do not return it to the pool
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Errors worth retrying: lost connections, serialization failures, deadlocks, server shutting down. */
export function isTemporaryDbError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (typeof code === 'string') {
    if (code === '40001' || code === '40P01') return true; // serialization failure, deadlock
    if (code.startsWith('08')) return true; // connection exception
    if (code.startsWith('57P')) return true; // admin shutdown, crash shutdown, cannot connect now
    if (code === '53300') return true; // too many connections
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE') return true;
  }
  const msg = (err as Error | null)?.message ?? '';
  return /Connection terminated|connection timeout|Client has encountered a connection error/i.test(msg);
}
