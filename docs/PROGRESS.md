# Progress

| Step | Status | Evidence |
|---|---|---|
| 0: Plan, requirements, ADR | done (`7a96949`) | n/a |
| 1: Virtual clock and test harness | **done** (2026-12-18) | `evidence/step-1-2026-12-17-schedule.md`, `evidence/step-1-2026-12-18-done-check.md` |
| 2: Intake (gate 2) | next | n/a |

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

## Open issues / carried into Step 2
1. **Measure real intake p99** for a single order, a 50-order batch and the largest batch, then
   confirm or lower the daytime speeds (60/120). Record the final schedule.
2. **Align the reconciler's DB query with the Step 2 schema.** `tools/reconcile/read-db.ts`
   assumes these columns: `order_no, source, retailer_id, rep_id, client_key, client_ref,
   state, delayed_at, held_of, failure_code`.
3. **Store the client ref.** The orders table needs a `client_ref` column. Intake stores and logs
   it, and never uses it in any decision.
4. **Set the intake body limit** from the measured batch size above, with margin (about 4 MiB).
5. **First real load-generator run** with the reconciler on a live DB and simulator.
6. **Simulator `Retry-After` is 5 virtual seconds** (`WAREHOUSE_RETRY_AFTER_S`). The client did not
   specify the value, so it is a test-harness setting.
7. **Two full 50-order chain batches go in the last 15 minutes** (`LOAD_PEAK_FULL_BATCHES=2`), so
   the 50-order and ~500-line batch sizes appear in the burst. These orders come out of the 300 and
   do not add to them.
