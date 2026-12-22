import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.ts';
import { createTestDb, type TestDb } from './helpers.ts';

describe('migrations', () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb(2);
  });
  afterAll(async () => db?.drop());

  it('creates the Step 2 schema on a fresh database', async () => {
    const { rows } = await db.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    );
    expect(rows.map((r) => r.table_name)).toEqual(['idempotency_keys', 'order_lines', 'orders', 'outbox', 'schema_migrations']);
  });

  it('has the columns the reconciler reads', async () => {
    await expect(
      db.pool.query('SELECT order_no, source, retailer_id, rep_id, client_key, client_ref, state, delayed_at, held_of, failure_code FROM orders'),
    ).resolves.toBeDefined();
  });

  it('running again changes nothing', async () => {
    expect(await migrate(db.url)).toEqual([]);
    const { rows } = await db.pool.query('SELECT version FROM schema_migrations');
    expect(rows).toHaveLength(3); // 0001_init, 0002_relay, 0003_metrics
  });
});
