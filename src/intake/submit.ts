// One order, one transaction (docs/PLAN.md "Intake rules"):
//   key lock -> rule 1 (stored outcome / conflict) -> content lock -> rules 4/5 -> insert
//   order + lines + outbox entry (not for HELD) + idempotency key.
// Lock order is always key then content, and a transaction holds at most one of each, so two
// transactions can never wait on each other in a cycle.
import { createHash } from 'node:crypto';
import type { PoolClient } from '../db/pool.ts';
import { contentHash, lockKey } from './content-hash.ts';
import { getOrder, type OrderView } from './orders.ts';
import { decide, type Candidate, type RuleSettings } from './rules.ts';
import type { Line } from './validate.ts';

export type Scope = 'rep' | 'chain';

export interface OrderInput {
  source: 'rep' | 'portal' | 'chain';
  retailerId: string;
  repId: string | null;
  chainId: string | null;
  /** Rep: tablet order ID; chain: PO number; portal: null. */
  clientKey: string | null;
  clientRef: string | null;
  clientCreatedAt: number | null;
  lines: Line[];
}

export interface SubmitSettings extends RuleSettings {
  repKeyRetentionMs: number;
  chainKeyRetentionMs: number;
}

export type SubmitResult =
  | { kind: 'accepted' | 'held' | 'merged' | 'stored'; order: OrderView; rule?: string }
  | { kind: 'conflict'; orderNo: string | null; reasons: string[] }
  | { kind: 'rejected'; reasons: string[]; stored: boolean; known?: true };

/** Hook for tests only: throw inside the transaction, just before commit. */
export type BeforeCommit = (input: OrderInput) => void | Promise<void>;

export function scopeOf(source: string): Scope | null {
  return source === 'rep' ? 'rep' : source === 'chain' ? 'chain' : null;
}

/** The idempotency key within its scope: rep (rep, tablet ID); chain (retailer, PO). */
export function scopedKey(source: string, repId: string | null, retailerId: string, clientKey: string | null): string | null {
  if (clientKey === null) return null;
  if (source === 'rep') return `rep:${JSON.stringify([repId, clientKey])}`;
  if (source === 'chain') return `chain:${JSON.stringify([retailerId, clientKey])}`;
  return null;
}

function keyColumn(key: string): string {
  return key.slice(key.indexOf(':') + 1);
}

/** Wakes idle relay slots (delivered when the transaction commits). */
export async function notifyOutbox(client: PoolClient): Promise<void> {
  await client.query(`SELECT pg_notify('outbox_due', '')`);
}

const amsterdamYear = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', year: 'numeric' });

async function nextOrderNo(client: PoolClient, now: number): Promise<string> {
  const { rows } = await client.query<{ n: string }>(`SELECT nextval('order_no_seq')::text AS n`);
  return `NK-${amsterdamYear.format(new Date(now))}-${rows[0]!.n.padStart(6, '0')}`;
}

/** Payload hash of a structurally invalid chain order (its rejection is stored under the key). */
export function rawPayloadHash(raw: unknown): string {
  return createHash('sha256').update(JSON.stringify(raw ?? null)).digest('hex');
}

/**
 * Rule 1 for a keyed order. Returns the stored outcome or a conflict, or null if the key is new
 * (or expired). Call with the key lock held.
 */
async function storedOutcome(client: PoolClient, key: string, payloadHash: string, now: number): Promise<SubmitResult | null> {
  const scope = key.slice(0, key.indexOf(':'));
  const { rows } = await client.query<{ payload_hash: string; outcome: string; order_no: string | null; reasons: string[] | null }>(
    `SELECT payload_hash, outcome, order_no, reasons FROM idempotency_keys WHERE scope = $1 AND key = $2 AND expires_at > $3`,
    [scope, keyColumn(key), new Date(now)],
  );
  const stored = rows[0];
  if (!stored) return null;
  if (stored.payload_hash !== payloadHash) {
    const what = scope === 'chain' ? 'this PO number was already used' : 'this tablet order ID was already used';
    return {
      kind: 'conflict',
      orderNo: stored.order_no,
      reasons: [`${what} with different contents${stored.order_no ? ` (order ${stored.order_no})` : ''}`],
    };
  }
  if (stored.outcome === 'rejected') return { kind: 'rejected', reasons: stored.reasons ?? [], stored: true, known: true };
  const order = await getOrder(client, stored.order_no!);
  if (!order) throw new Error(`idempotency key points at missing order ${stored.order_no}`);
  return { kind: 'stored', order };
}

async function saveKey(
  client: PoolClient,
  key: string,
  payloadHash: string,
  outcome: { orderNo: string } | { reasons: string[] },
  now: number,
  retentionMs: number,
): Promise<void> {
  const scope = key.slice(0, key.indexOf(':'));
  // An expired key that has not been purged yet is replaced.
  await client.query(
    `INSERT INTO idempotency_keys (scope, key, payload_hash, outcome, order_no, reasons, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (scope, key) DO UPDATE SET payload_hash = EXCLUDED.payload_hash, outcome = EXCLUDED.outcome,
       order_no = EXCLUDED.order_no, reasons = EXCLUDED.reasons, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at`,
    [
      scope,
      keyColumn(key),
      payloadHash,
      'orderNo' in outcome ? 'accepted' : 'rejected',
      'orderNo' in outcome ? outcome.orderNo : null,
      'reasons' in outcome ? JSON.stringify(outcome.reasons) : null,
      new Date(now),
      new Date(now + retentionMs),
    ],
  );
}

function retentionFor(key: string, s: SubmitSettings): number {
  return key.startsWith('chain:') ? s.chainKeyRetentionMs : s.repKeyRetentionMs;
}

export async function submitOrder(
  client: PoolClient,
  input: OrderInput,
  now: number,
  s: SubmitSettings,
  beforeCommit?: BeforeCommit,
): Promise<SubmitResult> {
  const hash = contentHash(input.retailerId, input.lines);
  const key = scopedKey(input.source, input.repId, input.retailerId, input.clientKey);

  if (key !== null) {
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey(`key|${key}`)]);
    const stored = await storedOutcome(client, key, hash, now);
    if (stored) return stored;
  }

  await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey(`content|${input.retailerId}|${hash}`)]);
  const { rows } = await client.query<{
    order_no: string; source: string; rep_id: string | null; retailer_id: string; client_key: string | null;
    accepted_at: Date; state: string; delayed_at: Date | null; fulfilled_at: Date | null;
  }>(
    `SELECT order_no, source, rep_id, retailer_id, client_key, accepted_at, state, delayed_at, fulfilled_at
       FROM orders
      WHERE retailer_id = $1 AND content_hash = $2 AND state NOT IN ('FAILED', 'CLOSED_DUPLICATE')`,
    [input.retailerId, hash],
  );
  const candidates: Candidate[] = rows.map((r) => ({
    orderNo: r.order_no,
    source: r.source,
    key: scopedKey(r.source, r.rep_id, r.retailer_id, r.client_key),
    acceptedAt: r.accepted_at.getTime(),
    state: r.state,
    delayedAt: r.delayed_at?.getTime() ?? null,
    fulfilledAt: r.fulfilled_at?.getTime() ?? null,
  }));
  const decision = decide({ source: input.source, key }, candidates, now, s);

  if (decision.kind === 'merge') {
    const order = await getOrder(client, decision.orderNo);
    return { kind: 'merged', order: order!, rule: decision.rule };
  }

  const orderNo = await nextOrderNo(client, now);
  const held = decision.kind === 'hold';
  await client.query(
    `INSERT INTO orders (order_no, source, retailer_id, rep_id, chain_id, client_key, client_ref, content_hash, line_count,
                         client_created_at, accepted_at, state, held_of)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      orderNo, input.source, input.retailerId, input.repId, input.chainId, input.clientKey, input.clientRef, hash,
      input.lines.length, input.clientCreatedAt === null ? null : new Date(input.clientCreatedAt), new Date(now),
      held ? 'HELD' : 'RECEIVED', held ? decision.heldOf : null,
    ],
  );
  await client.query(
    `INSERT INTO order_lines (order_no, line_no, product_code, quantity, unit_price, promotion_code)
     SELECT $1, t.line_no, t.product_code, t.quantity, t.unit_price, t.promotion_code
       FROM unnest($2::int[], $3::text[], $4::bigint[], $5::numeric[], $6::text[])
         AS t(line_no, product_code, quantity, unit_price, promotion_code)`,
    [
      orderNo,
      input.lines.map((_, i) => i + 1),
      input.lines.map((l) => l.productCode),
      input.lines.map((l) => l.quantity),
      input.lines.map((l) => l.unitPrice),
      input.lines.map((l) => l.promotionCode),
    ],
  );
  // A HELD order gets no outbox row: the relay can never claim it. Release adds the row (Step 3).
  if (!held) {
    await client.query(`INSERT INTO outbox (order_no, created_at, next_attempt_at, priority_at) VALUES ($1, $2, $2, $2)`, [orderNo, new Date(now)]);
    await notifyOutbox(client);
  }
  if (key !== null) await saveKey(client, key, hash, { orderNo }, now, retentionFor(key, s));
  if (beforeCommit) await beforeCommit(input);

  const order = await getOrder(client, orderNo);
  return held ? { kind: 'held', order: order!, rule: decision.rule } : { kind: 'accepted', order: order! };
}

/** A structurally invalid chain order with an identifiable key: store the rejection under the key. */
export async function rejectChainOrder(
  client: PoolClient,
  retailerId: string,
  poNumber: string,
  raw: unknown,
  reasons: string[],
  now: number,
  s: SubmitSettings,
): Promise<SubmitResult> {
  const key = scopedKey('chain', null, retailerId, poNumber)!;
  const payloadHash = rawPayloadHash(raw);
  await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey(`key|${key}`)]);
  const stored = await storedOutcome(client, key, payloadHash, now);
  if (stored) return stored;
  await saveKey(client, key, payloadHash, { reasons }, now, s.chainKeyRetentionMs);
  return { kind: 'rejected', reasons, stored: true };
}
