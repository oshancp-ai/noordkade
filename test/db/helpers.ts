// A throwaway database per test file on the Compose Postgres. Fails loudly (never skips) when
// Postgres is not reachable: the intake tests are gate 2's proof.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../../src/db/migrate.ts';
import { createPool, type Pool } from '../../src/db/pool.ts';

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://noordkade:noordkade@localhost:5432/noordkade';

export interface TestDb {
  name: string;
  url: string;
  pool: Pool;
  drop: () => Promise<void>;
}

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  try {
    await c.connect();
  } catch (err) {
    throw new Error(`Postgres not reachable at ${ADMIN_URL.replace(/:[^:@/]+@/, ':***@')}: run \`docker compose up -d postgres\` (${(err as Error).message})`);
  }
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

export async function createTestDb(poolSize = 30): Promise<TestDb> {
  const name = `nk_test_${randomBytes(6).toString('hex')}`;
  await admin((c) => c.query(`CREATE DATABASE ${name}`));
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  await migrate(url.toString());
  const pool = createPool(url.toString(), poolSize);
  return {
    name,
    url: url.toString(),
    pool,
    drop: async () => {
      await pool.end();
      await admin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}
