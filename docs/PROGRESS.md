# Progress

| Step | Status | Evidence |
|---|---|---|
| 0: Plan, requirements, ADR | done (`7a96949`) | n/a |
| 1: Virtual clock and test harness | **done** (2026-12-18) | `evidence/step-1-2026-12-17-schedule.md`, `evidence/step-1-2026-12-18-done-check.md` |
| 2: Intake (gate 2) | **done** (2026-12-18) | `evidence/step-2-2026-12-18-done-check.md` (+ tests log, latency JSON, intake-only reconcile report) |
| 3: Relay (gate 1) | next | n/a |

## Step 1: what was built
- **Toolchain:** Node 22.15.0 (`.nvmrc`), TypeScript 7.0.2, Vitest 5.1.2, Fastify 5.12.10,
  pg 8.23.1, pino 10.4.0, tsx 4.23.16, all pinned exactly. One Dockerfile (`node:22.15.0-slim`).
  Compose runs `postgres:18.1-alpine` and `warehouse-sim`, both with healthchecks.
- **`src/config`:** every Step 1 setting, the schedule parser and `schedules/certification.json`.
  `RUN_SCHEDULE` and `RUN_REAL_START` are shared by every process.
- **`src/clock`:** a piecewise virtual↔real mapping and an injectable real-time source. That source
  is the only place allowed to use `Date.now` and `setTimeout`, which `test/guard.test.ts` enforces.
  The clock offers `now`, `sleep`, `sleepUntil`, `timeoutSignal` and `every`.
- **`sim/warehouse`:**
  - a seeded catalogue and 422 codes;
  - in-memory records with an append-only journal (atomic per order number, survives a restart);
  - quick 503s, and hangs that record late or never;
  - 429 above 20 concurrent calls, where a client that disconnects frees its slot (A5);
  - lookup;
  - a scheduled outage plus admin start/stop, and a dump endpoint.
- **`tools/loadgen`:**
  - a seeded plan (A10/A13/A14 volumes);
  - rep, portal and chain client state machines behind an `IntakeTransport`;
  - re-entries only in reaction to DELAYED being seen;
  - a JSONL ledger.

  It is written against `docs/api.md`, the intake contract Step 2 implements.
- **`tools/reconcile`:** a per-order classifier (OK, LOST, DUPLICATED, UNEXPECTED, UNFINISHED and
  orphans) that joins on client ref, client key and answered order numbers. Exit codes: 0 OK,
  1 NOT OK, 2 bad input.
- **Agreed changes (2026-12-17):**
  - real speed runs 16:00–17:30 on day 2;
  - a client ref goes on every order (`X-Client-Ref` header, `clientRef` per chain order);
  - new assumption A14 (source mix and population).

  PLAN.md, REQUIREMENTS.md and the ADR are updated to match.

## Measured numbers (for the ADR / COST.md / later steps)
- **Certification run:** about 140 real minutes, 90 of them the real-time window (provisional speeds).
- **Timer lag:** real lag is at most 2 ms. Virtual lag p99/max: speed 60 is 120/120 ms, speed 120 is
  240/240 ms, speed 600 is 600/1200 ms.
- **Load plan:** 7,000 new orders. Day 2 has 900 created in 16:00–17:00 (874 reach intake then)
  and 300 in 16:45–17:00 (309 reach intake). There are 7,039 logical orders plus 26 corrections.
  - Expected outcomes: deliver 6,929, warehouse-reject 84 (1.2%), intake-reject 26.
  - 327 chain batches, at most 50 orders each.
- **Largest chain batch body:** 1,856,187 bytes (50 orders, 22,523 lines). The worst case of
  50 × 500 lines is about 2.1 MB. Fastify's 1 MiB default is too small.

## Step 1 open issues: resolved in Step 2
1. Intake p99 measured; schedule speeds 60/120/600 confirmed unchanged (Step 2 evidence §5).
2. The reconciler's DB columns match the Step 2 schema (`test/db/migrate.test.ts` checks it).
3. `client_ref` is stored and logged, and used by the reconciler.
4. Body limit set from the measured size: `INTAKE_BODY_LIMIT_BYTES` = 10 MiB.
5. First real load-generator run done (intake only; reconciler OK 878 of 878).

Still open from Step 1:
- **Simulator `Retry-After` is 5 virtual seconds** (`WAREHOUSE_RETRY_AFTER_S`). The client did not
  specify the value, so it is a test-harness setting.
- **Two full 50-order chain batches in the last 15 minutes** (`LOAD_PEAK_FULL_BATCHES=2`).

## Step 2: what was built
- **Decisions agreed 2026-12-18**, recorded in PLAN.md and the ADR:
  - the outbox is the relay's work queue, and a HELD order has no outbox row;
  - portal rule 4 merges into an identical order from any source within 10 minutes, while keyed
    orders are held (rule 5a);
  - the first real load-generator run is intake-only.
- **`src/db`:** pool, transaction helper, temporary-error classifier, and a migration runner
  (advisory lock, `schema_migrations`). `0001_init.sql` holds orders, order_lines, outbox,
  idempotency_keys, the order-number sequence, the unique (retailer, PO) index for chains, and the
  (retailer, content hash, accepted_at) index. Nothing reads the database clock.
- **`src/status`:** all status texts, and the internal → API state mapping.
- **`src/intake`:**
  - `validate.ts` checks structure only; `content-hash.ts` canonicalises (decimals as strings);
    `rules.ts` is the pure decision for rules 4 and 5a–c;
  - `submit.ts` handles one order per transaction: key lock, then content lock, then the stored
    outcome or conflict, then the rules, then the inserts;
  - `batch.ts` gives one transaction per order, internal retries, a deadline and 503;
  - `app.ts` serves `POST /orders`, `POST /chain-batches`, `GET /orders/:orderNo`,
    `GET /orders?retailer=|rep=`, `GET /cs/orders?state=FAILED|HELD|DELAYED&source=` and
    `GET /health`;
  - `purge.ts` deletes expired rep keys on the clock.

  pino logs carry orderNo, client key and client ref.
- **Compose `intake` service** on :8080 (migrates at start, healthcheck).
  `tools/bench/intake-latency.ts` measures latency.
- **Load generator:** a `--from/--to/--stop-at` slice. **Reconciler:** an `--intake-only` mode.
- **Tests:** 193 in total (81 new), including concurrent same-key, double-click and hold
  paths, and 50 re-entry/fulfil races.

## Measured numbers (Step 2; for the ADR / COST.md / later steps)
- **Intake latency** (Docker, real time), p99:
  - single order: 9 ms (17 ms during a warehouse outage);
  - 50-order batch: 256 ms;
  - 50 × 500-line batch (2.03 MB): 700 ms;
  - resend of a committed batch: 103 ms.
- **Intake-only peak hour at speed 5:** single orders p99 22 ms; batches p99 435 ms. No 503s and
  no client timeouts.
- **Database size, first reading** (875 orders and 57,104 lines from the intake-only run,
  including indexes; Step 6 measures properly):
  - orders: about 674 B per order;
  - order_lines: about 119 B per line (average 65 lines per order in the peak-hour mix);
  - idempotency_keys: about 400 B per key;
  - outbox: about 235 B per row.

## Open issues / carried into Step 3
1. **The relay sets `delayed_at`** at `DELAYED_AFTER_MS`. Until then, DELAYED is never shown.
   Intake rule 5b already uses order age, not the flag.
2. **Customer-service release and close of HELD orders** (release inserts the outbox row in the
   same transaction), and the ops commands (list or replay DELAYED, lookup).
3. **Re-measure "intake unaffected by a slow or hanging warehouse"** with the relay running.
4. **Wrong `accepted_at` order between racing identical requests.** `now` is read before the
   advisory lock is taken, so of two such requests, the one that waited for the lock can get the
   earlier `accepted_at`. The rules still decide correctly, as the race tests show. Move the clock
   read after the lock if exact ordering is ever needed.
5. **Pino's `time` field is real time.** Adding the virtual time to log lines belongs with Step 4
   (observability).
