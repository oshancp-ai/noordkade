# Progress

| Step | Status | Evidence |
|---|---|---|
| 0: Plan, requirements, ADR | done (`7a96949`) | n/a |
| 1: Virtual clock and test harness | **done** (2026-12-18) | `evidence/step-1-2026-12-17-schedule.md`, `evidence/step-1-2026-12-18-done-check.md` |
| 2: Intake (gate 2) | **done** (2026-12-18) | `evidence/step-2-2026-12-18-done-check.md` (+ tests log, latency JSON, intake-only reconcile report) |
| 3: Relay (gate 1) | **done** (2026-12-20) | `evidence/step-3-2026-12-20-done-check.md`, `evidence/step-3-2026-12-20-replays.md` (+ 2 reconcile reports, 2 run summaries, tests log) |
| 4: Detection | **done** (2026-12-22) | `evidence/step-4-2026-12-22-done-check.md`, `evidence/step-4-2026-12-21-detection.{md,json}` (+ alerts JSONL, schedule, reconcile report, tests log, alert-rules log) |
| 5: Recovery and certification runs (both gates) | **done** (2026-12-28) | `evidence/step-5-2026-12-28-done-check.md`, `evidence/step-5-2026-12-28-certification.md` (+ reconcile, summary, detection, alerts, on-call and worker-kill files per share, Postgres-restart files, schedule, tests log, alert-rules log) |
| 6: ADR, cost, reusable asset | **done** (2026-12-30) | `evidence/step-6-2026-12-30-done-check.md` (+ measurements, prices, tests log, alert-rules log) |
| 7: Rehearsal for the unseen change | next | n/a |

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

## Step 2 open issues (status after Step 3)
1. **Resolved in Step 3:** the relay sets `delayed_at` (the sweep in `src/worker/delayed.ts`).
2. **Resolved in Step 3:** customer-service release and close of HELD orders, and the ops commands.
3. **Measured in Step 4:** intake during the outage with the relay running. p99 for `/orders` was
   unchanged at 25 ms, and `/chain-batches` rose to 965 ms; there were no 5xx responses (see the
   Step 4 numbers).
4. **Wrong `accepted_at` order between racing identical requests.** `now` is read before the
   advisory lock is taken, so of two such requests, the one that waited for the lock can get the
   earlier `accepted_at`. The rules still decide correctly, as the race tests show. Move the clock
   read after the lock if exact ordering is ever needed.
5. **Pino's `time` field is real time.** Adding the virtual time to log lines belongs with Step 4
   (observability).

## Step 3: what was built
- **Decisions agreed 2026-12-18**, recorded in PLAN.md, REQUIREMENTS.md §5, the ADR and CLAUDE.md:
  - a released HELD order's clock (DELAYED, age) starts at `released_at`; the hold rule still
    uses `accepted_at`;
  - a minimal customer-service actor now (`tools/csactor`);
  - the Step 3 runs use the `replay` schedule (day 2 16:00–17:30 at speed 10).
- **`0002_relay.sql`:** `orders.released_at`; `outbox.priority_at`, `done_at` and `last_outcome`;
  the due index over open rows; lease and in-flight indexes. Finished outbox rows are kept.
- **`src/worker`:**
  - `store.ts` claims with `FOR UPDATE SKIP LOCKED` and a lease, oldest `priority_at` first. A
    retry is only recorded by the lease owner; a success is recorded whoever owns it;
  - `warehouse-client.ts` sends the stored lines unchanged, and does lookup;
  - `backoff.ts` (full jitter) and `circuit.ts` (per replica, half-open probes);
  - `relay.ts`: 8 slot loops per replica, LISTEN/NOTIFY wake-up, a fallback poll, 429 →
    Retry-After plus a warning;
  - `delayed.ts`: the DELAYED sweep;
  - `main.ts`: a `/health` endpoint on :8081 showing the circuit state.
- **Intake:** `POST /cs/orders/:orderNo/release|close` (row lock; 409 if the order is not HELD).
  A release inserts the outbox row in the same transaction. The CS list shows `clientRef`.
- **Tools:**
  - `npm run ops` (DELAYED list and replay; HELD list, release and close; lookup);
  - `npm run csactor`;
  - `tools/run/replay.sh <share>`;
  - `npm run run:summary`.
- **Compose:** a `worker` service with 2 replicas. Postgres runs with `max_connections=300`.
- **Simulator:** reports `peakInFlight`, so the 16-call budget can be checked.
- **Tests:** 225 in total (32 new in `test/worker`).

## Measured numbers (Step 3; for the ADR / COST.md / later steps)
- **Replays without the outage (`replay` schedule):** both reconciled OK 7,065 of 7,065, with 6,955
  FULFILLED and 84 FAILED. Each took about 53 real minutes.
- **Warehouse calls per order:** 1.115 (7,852 calls for 7,039 orders) at both shares. At most
  4 calls per order at share 0, and 6 at share 1.
- **Fulfilment time from acceptance (virtual):**
  - p50 9.1 s, p95 30.6 s, p99 36–37 s, max 79–82 s;
  - no order reached 10 minutes (0 DELAYED).
- **Share 1:** 198 retries got a 409, and 212 late records were no-ops. In both cases there was
  one record per order.
- **Client timeouts caused only by compression:** 1, a relay call at night speed 600; the retry
  got 409. No client timeout and no 503.
- **Database connections at runtime:** 46, made up of intake 20 plus 2 workers × (12 pool + 1
  LISTEN). That is under the default of 100. The limit of 300 is only for running the parallel test
  databases alongside the stack.
- **Database size after a full replay** (7,039 orders, 315,377 lines at 44.8 per order;
  including indexes):
  - orders: about 493 B per order;
  - order_lines: about 118 B per line;
  - outbox (finished rows kept): about 169 B per row;
  - idempotency_keys: about 797 B per key (only 2,210 keys, so indexes dominate).

## Step 3 open issues (status after Step 4)

1. **Resolved in Step 4:** metrics and alerts:
   - circuit state per replica: `nk_circuit_state`;
   - 429s: `nk_warehouse_answers_total{class="429"}`, plus a WARN alert;
   - `nk_orders_open{state="DELAYED"}`, and `nk_oldest_unconfirmed_age_seconds` measured from
     `coalesce(released_at, accepted_at)`;
   - calls per order: warehouse answers divided by finished orders.
2. **Resolved in Step 4:** log lines carry real `time` and virtual `vtime` (Step 2 issue 5).
3. **Step 5: DELAYED, HELD, the customer-service actor and the circuit have only run in tests.**
   The no-outage replays never triggered them. The certification runs with the 20-minute outage
   must show them in real runs, including the actor releasing top-ups and closing re-entries.
4. **Step 5: compression-only timeouts.** At night speed 600, a 20 s virtual call timeout is
   33 ms in real time, so a few relay timeouts and 409s are expected. They are harmless (same
   order number), but count them and report them separately.
5. **The circuit is per replica, in memory** (ADR 8). After a restart a replica starts closed and
   re-learns from its own calls.
6. **Still open from Step 2:** issue 4 (`accepted_at` order between racing identical requests).
   Issue 3 (intake latency during an outage with the relay running) was measured in Step 4.
   Item 3 above is partly shown by the Step 4 run: DELAYED, HELD, the actor closing re-entries
   and the circuit all happened in a real run, but no top-up was released.

## Step 4: what was built
- **Decisions agreed 2026-12-21**, recorded in PLAN.md and the ADR ("Detection (decided in Step 4)"):
  - the proof is a peak-hour run;
  - the first user-visible problem is the earlier of (a), what the load generator's users saw, and
    (b), what the database says users could have seen;
  - alert thresholds are generated from `src/config`;
  - HELD is excluded from age and 15-minute checks.
  REQUIREMENTS.md is unchanged: no requirement-driven default moved.
- **`src/metrics`:**
  - `registry.ts`, with process metrics;
  - `intake.ts`: HTTP counters and a histogram in real seconds by route template, intake outcomes
    and known-key repeats;
  - `db-gauges.ts`: one SQL snapshot per scrape, giving the oldest unconfirmed age (virtual, HELD
    excluded, released orders from `released_at`), open orders by state, three invariant checks,
    `nk_db_gauges_ok` and virtual time;
  - `relay.ts`: answers by class, call duration in virtual seconds, in-flight calls against the
    budget, circuit state and transitions, finished orders.
  No label carries a per-order id.
- **`0003_metrics.sql`:** a partial index over open orders, for the gauges.
- **`src/logging.ts`:** pino with real `time` and virtual `vtime`, used by intake and the workers.
  Intake serves `/metrics`, and each worker serves it on :8081.
- **Alerts:**
  - `tools/ops/gen-alerts.ts` renders `ops/prometheus/{alerts,prometheus}.yml` and
    `ops/alertmanager/alertmanager.yml` from `src/config`;
  - promtool unit tests are in `ops/prometheus/alerts.test.yml` (`npm run test:alerts`);
  - 7 PAGE rules: circuit not closed for 1 min, oldest unconfirmed > 5 min, DELAYED > 0, intake
    5xx, intake p99 > 2 s, intake down, invariant;
  - 6 WARN rules: failure ratio above normal, 429, known-key repeats, HELD rising, a relay replica
    down, DB gauges unavailable.
- **Compose:** Prometheus 3.17.0 (scrape and evaluation every 5 s; the simulator is never
  scraped), Alertmanager 0.35.1, Grafana 13.3.3 (the provisioned dashboard "Noordkade order
  intake", 18 panels) and `tools/alertsink`. The sink writes `runs/<id>/alerts.jsonl`. That makes
  9 containers.
- **Load generator:** writes user-visible problems to `runs/<id>/problems.jsonl`: intake errors,
  DELAYED seen (fixed so it fires on any change to DELAYED), and unfulfilled 15 minutes after the
  202. It also writes `first-user-visible-problem` to the ledger.
- **Run tooling:**
  - `tools/run/peak.sh`, with the `peak` schedule;
  - `tools/run/detection.ts` and `judge.ts` (`npm run run:detection`);
  - `tools/run/common.sh`, shared with `replay.sh`: process groups, so no leftover customer-service
    actors, and a suspend watchdog (a real-time jump over 30 s → exit 3, `INVALID`);
  - `tools/run/awake.sh`: the systemd and GNOME sleep inhibitors.
- **Tests:** 262 in total (37 new).

## Measured numbers (Step 4; for the ADR / COST.md / later steps)
- **Detection** (peak run at share 0, outage 16:40–17:00):
  - the first page (`CircuitNotClosed`, Prometheus `startsAt` 16:41:59) reached the sink at
    16:42:04, 124 s after the outage started;
  - then `OldestUnconfirmedOrder` paged at 16:45:04, and `OrdersDelayed` at 16:50:09;
  - the first DELAYED order was at 16:50:00, and the first user saw a problem at 16:54:54;
  - the page lead was 476 s, with no false pages.
- **Intake during the outage, with the relay running** (Step 2 issue 3):
  - p99 for `/orders`: 25 ms during the outage (25 ms before);
  - p99 for `/chain-batches`: 965 ms during the outage (248 ms before);
  - 0 responses with a 5xx status.
- **Outage cost** (1,213 warehouse orders):
  - 1.17 warehouse calls per order, and up to 19 for one order;
  - 121 orders DELAYED: 118 then FULFILLED, 3 FAILED with a 422;
  - 11 HELD, all closed by the actor;
  - reconcile OK 1,227 of 1,227 (information only; the run was cut short).
- **Real duration of a peak run:** about 100 minutes.

## Step 4 open issues (status after Step 5 is at the end)
1. **Keep the machine awake during long runs.** A lid close suspends even with the sleep
   inhibitors. The watchdog makes such a run INVALID (exit 3). The Step 4 run lost its tail after
   17:05 this way (see its done-check). The Step 5 runs (about 140 min) need the lid open and AC
   connected.
2. **Chain-batch p99 rose from 248 to 965 ms during the outage.** That is still under the 2 s
   page, but watch it at full certification load. The likely cause is relay retries competing for
   Postgres.
3. **Not yet seen in a real run:** releasing a HELD top-up (Step 3 item 3), and the 429 and
   failure-ratio warnings.
4. **Still open:** Step 3 items 4 (compression-only timeouts), 5 (per-replica circuit) and 6.

## Step 5: what was built
- **Decisions agreed 2026-12-22**, recorded in PLAN.md and the ADR ("Recovery (decided in Step 5)").
  REQUIREMENTS.md is unchanged: no requirement-driven default moved.
- **`docs/RUNBOOK.md`:** warehouse outage, HELD and FAILED, worker crash, intake/Postgres restart,
  warnings and paging policy.
- **`tools/oncall`:** a scripted on-call that follows the runbook in automated runs.
- **Relay fixes:**
  - each process start has its own lease-owner id (a restarted container used to reuse the old one);
  - a lost LISTEN connection is restored.
- **Run tooling:**
  - `cert.sh`, `dbrestart.sh`, `kill-worker.ts` and `at.ts`;
  - `awake.sh` now also blocks the lid-close suspend;
  - the summary has the real-time window, re-entry phases, the worker-kill check and timeouts per
    segment; detection is judged only inside the real-time window.
- **Tests:** 277 in total (15 new).

## Measured numbers (Step 5; for the ADR / COST.md / later steps)
Share 0 / share 1:
- **Reconcile:** OK 7,078 of 7,078 / OK 7,077 of 7,077. FULFILLED 6,955 and FAILED 84 in both.
- **Real duration:** 134.5 min each.
- **Detection:** first page 122.6 s / 119.4 s after the outage started; lead 474.8 s / 477.5 s; no
  false pages.
- **Outage:** largest backlog 366 / 366; DELAYED 121 / 121; drain 292 s / 352 s; 71 / 69 orders
  seen unfulfilled after 15 minutes.
- **Peak-hour fulfilment age:** p50 9.0 s / 8.1 s; p99 1,177 s / 1,181 s; max 1,224 s / 1,239 s.
- **Intake p99 during the outage:** `/orders` 25 ms and `/chain-batches` 483 ms in both; no 5xx.
- **Warehouse calls per order:** 1.13 / 1.13. Share 1 had 202 resends answered 409, with no duplicate.
- **HELD:** 17 / 16, of which 13 / 12 re-entries closed and 4 / 4 top-ups released.
- **Postgres stopped for 60 s:** 11 orders got a 503 and all were accepted later; both workers
  reconnected at 16:11:05; reconcile OK 408 of 408.

## Open issues after Step 5
1. **Resolved in Step 5:** keeping the laptop awake (lid close is blocked); releasing a HELD top-up
   in a real run; compression-only timeouts (0 in both runs).
2. **Chain-batch p99 during the outage** was 483 ms in both runs, against 965 ms in Step 4. Both are
   under the 2 s page.
3. **A 60 s Postgres stop sends no page:** `IntakeErrors` needs 120 s of 5xx answers. A longer stop
   was not tested.
4. **Seen in the parallel pair (share 1):** a re-entry after the drain, held and closed. Neither gate
   run had one.
5. **Resolved 2026-12-28:** the run scripts start Postgres and migrate it themselves.
6. **Done 2026-12-29:** both shares in parallel on two stacks (`tools/run/cert-pair.sh`), see below.
7. **Not yet seen in a real run:** the 429 and failure-ratio warnings.
8. **Still open:** the per-replica circuit state (Step 3 item 5) and the `accepted_at` order between
   racing identical requests (Step 2 item 4).

## Parallel certification runs (2026-12-29, between Steps 5 and 6)
Evidence: `evidence/step-5-parallel-2026-12-28-comparison.md`. The gate 1 evidence is still the solo pair.
- **Built:** `NK_STACK` (second stack with its own ports, database and volumes), `cert-pair.sh`, and a
  shorter `certification` schedule. Both shares take 100 min together, against 134.5 min each.
- **Result:** share 1 OK 7,077 of 7,077. Share 0 was first NOT OK (1 UNEXPECTED): the reconciler
  expected a repeat of a FAILED order to be closed, against intake rule 5. After correcting that
  rule, the same saved data gives OK 7,078 of 7,078. The pair was not run again.
- **Against the limits set before the run:** all met. The closest is chain-batch p99 in the outage at
  share 0: 965 ms (limit 1 s).
- **Compression-only 503s:** 53 and 13 order attempts, all accepted on resend.
- **Tests:** 281 in total (4 new).
- **Open:** no full run has started with the corrected reconciler rule yet; the next pair (Step 7
  rehearsal) will be the first.

## Step 6: what was built
- **Decisions agreed 2026-12-30**, recorded in PLAN.md and the ADR: the database is priced in two zones; the
  reusable asset is a separate runbook template. REQUIREMENTS.md gained assumption A15 (lines per order).
- **`docs/COST.md`**, with tables generated by `tools/cost/model.ts` from measurements and looked-up prices.
- **`docs/RUNBOOK-TEMPLATE.md`:** what a service needs first, how to choose the numbers, placeholders, a drill.
- **ADR accepted:** measured numbers, decisions 15 and 16, all 15 assumptions, 6 more accepted failure modes.
- **Tests:** 293 in total (12 new).

## Measured numbers (Step 6)
- **Cost per 1,000 orders:** $3.31 at normal volume, $2.08 at quarter end. $221 a month, almost all fixed.
- **Per 1,000 orders, normal day / quarter end:** warehouse calls 1,111 / 1,123; database 5.95 / 6.2 MB; logs
  0.61 / 0.63 MB.
- **CPU in the peak hour:** intake 27 CPU-seconds and both relays 69, against 23 and 64 in an idle hour.
- **Highest memory:** intake 133 MB, one relay 170 MB.

## Open issues after Step 6
1. **`test/metrics/relay-metrics.test.ts` can fail on a busy machine:** it allows 70 ms of real delay at ×100.
   Run the tests without a stack or other heavy work alongside.
2. **Nothing has run on AWS.** Sizes come from local measurements plus margin. Postgres memory in the peak
   hour was not recorded.
3. **The archive job is priced but not built.**
4. **Still open:** the items under "Open issues after Step 5" that are not marked resolved.
