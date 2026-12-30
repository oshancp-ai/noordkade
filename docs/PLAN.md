# Plan

Seven steps, done in order. Each step ends with a done-check that must pass before moving on.
One-week schedule: Step 1 Day 1, Step 2 Day 2, Step 3 Day 3, Step 4 Day 4, Steps 5–6 Day 5,
Step 7 Days 6–7. Step 1 is the heaviest (virtual clock); if it overruns, take time from Step 7.
All requirements are final (see `REQUIREMENTS.md`); open points are assumptions A1–A15 there.

## Repo layout
```
CLAUDE.md
docker-compose.yml
docs/            brief.pdf, REQUIREMENTS.md, PLAN.md, RUNBOOK.md, RUNBOOK-TEMPLATE.md, COST.md, adr/, evidence/
src/clock/       shared virtual clock (service, worker, simulator, load generator, tools)
src/config/      single config module (env vars + defaults) and run-schedule loader
src/intake/      Fastify API: single orders, chain batches, status, customer-service lists
src/worker/      outbox relay: leases, retries, circuit breaker, warehouse client
src/db/          migrations, queries
src/metrics/     prom-client registry and metric definitions
src/status/      status texts (one module)
sim/warehouse/   warehouse simulator
tools/loadgen/   load generator (writes the ledger)
tools/reconcile/ reconciler
tools/ops/       runbook commands
tools/csactor/   scripted customer-service actor for automated runs
tools/cost/      measurements, price lookup and cost model for COST.md
ops/             prometheus.yml, alert rules, alertmanager.yml, grafana dashboards
test/            Vitest unit and integration tests
```

## Order lifecycle
| State | Status text the rep/retailer sees (`src/status`) | Meaning | Who acts |
|---|---|---|---|
| ACCEPTED (internally RECEIVED / SUBMITTING / RETRY_WAIT) | "Received, being sent to the warehouse" | Saved with outbox entry | worker |
| DELAYED (flag on an unfulfilled order, set 10 min after acceptance) | "Delayed: the warehouse is not reachable. We will still deliver this order. Do not enter it again" | Still retried; resumes by itself when the warehouse answers; operations can force a replay | worker, operations |
| HELD | "On hold: this may repeat order N. Customer service will contact you" | Possible re-entry; not sent until customer service decides | customer service |
| FULFILLED | "Confirmed by the warehouse" | Warehouse answered 2xx or 409 | — |
| FAILED | "Failed: <warehouse reason>. Enter a corrected order if you still need the goods" | Warehouse answered 422; finished | customer service |
| CLOSED_DUPLICATE | "Closed as a repeat of order N, which is being delivered" | Customer service confirmed a re-entry | — |
Not stored as orders: chain orders rejected at intake (per-PO answer with reason, outcome kept
under the key) and single orders rejected at intake (400 with reasons).
"Failed" is used ONLY for warehouse rejections. The exact wording is ours and may be refined.

## Intake rules (per order, one transaction)
1. Keyed order, key known → return the stored outcome unchanged (order number + current status, or
   the stored rejection). Same key, different contents → reject as conflict.
2. Structural validation (only what intake can judge): retailer ID; chain PO number / rep IDs; at
   least one line; product code present; quantity a positive integer; unit price a non-negative
   decimal; promotion code optional; at most `MAX_LINES_PER_ORDER` lines (≥2× the ~500 stated).
   Product codes, prices and promotions are NOT checked: the warehouse owns them.
3. Advisory lock on (retailer, content hash); all sources share it.
4. Portal (no key): identical order from any source (not FAILED, not CLOSED_DUPLICATE) accepted
   within the last 10 minutes → return that order (double click; never two real orders within
   10 minutes). Only portal orders are merged; keyed orders are held (rule 5a).
5. Hold rule → HELD if an identical earlier order (not FAILED, not CLOSED_DUPLICATE):
   a. was accepted within the last 10 minutes and this order has a different key (keyed sources;
      an earlier portal order has no key, so it counts as a different key); or
   b. is not yet fulfilled (accepted more than 10 minutes ago, so it is or will be DELAYED); or
   c. was ever DELAYED and was fulfilled within `REENTRY_HOLD_LOOKBACK_HOURS`.
6. Otherwise accept: insert order + lines + outbox entry; return 202 with the order number.
   A HELD order is stored without an outbox entry; releasing it adds the entry (Step 3).
Content hash = retailer + multiset of lines (product code, quantity, unit price, promotion code),
canonicalised: lines sorted, fixed decimal formatting, empty promotion code normalised.

Chain batches: each order in its own transaction with its own result. If any order cannot be
committed because of a temporary failure (after `BATCH_INTERNAL_RETRIES`) or the request reaches
`BATCH_DEADLINE_MS`, keep what was committed and answer 503 for the whole batch: the chain resends
the same batch and the committed orders return their stored outcome. Never answer "rejected" for
a temporary failure (the chain would correct it and re-enter it with a new PO number).
Single orders: temporary failure → 503 (assumption A6 for reps; portal users click again and
rule 4 applies).

## Warehouse relay rules
| Warehouse answer | Action |
|---|---|
| 2xx | FULFILLED |
| 409 | FULFILLED (it already has the order) |
| 422 | FAILED with reason code + text; never retried |
| 503 | Not recorded: retry with the same order number after backoff |
| Timeout (our `WAREHOUSE_CALL_TIMEOUT_MS`) | Unknown: retry with the same order number; a 409 later settles it |
| 429 | Wait for Retry-After, then retry; does not count as a warehouse failure for the circuit; raise a warning (our budget is wrong) |
Global budget: `WORKER_REPLICAS × WORKER_CONCURRENCY` = 16 ≤ 20, leaving 4 calls for lookups
(runbook tool uses at most 1). Oldest orders first. The lookup is not used in the processing path.
Circuit breaker opens on failure ratio well above the normal 10% or on consecutive timeouts; while
open, only half-open probes are sent. When it closes, DELAYED orders become due immediately.

## Settings catalogue (defaults in `src/config`)
| Setting | Default | Source / reason |
|---|---|---|
| `RUN_SCHEDULE` | real time throughout | Segments (virtual start, end, speed). Certification schedule in Step 1 |
| `WAREHOUSE_LATENCY_MS` | 8000 | Client: fixed in every test |
| `WAREHOUSE_FAILURE_RATE` | 0.10 | Brief |
| `WAREHOUSE_TIMEOUT_SHARE` | 0.5 | A2: share of failures that are timeouts (rest 503) |
| `WAREHOUSE_TIMEOUT_RECORDED_SHARE` | 0.5 (dev); certification at 0 and 1 | A3 |
| `WAREHOUSE_HANG_MS` | 60000 | Simulated timeout hangs past our timeout; may record late |
| `WAREHOUSE_MAX_CONCURRENT` | 20 | Client: above → 429 + Retry-After |
| `WAREHOUSE_REJECT_RATE` | 0.01 | Client: ~1 in 100 (planted by the load generator) |
| `WAREHOUSE_OUTAGE_START` / `_MINUTES` | day-2 16:40 / 20 | A1; outage = hang, lookup down, nothing recorded |
| `WAREHOUSE_CALL_TIMEOUT_MS` | 20000 | Above 8 s so slow is not failed; bounds slot time in an outage |
| `WORKER_REPLICAS` / `WORKER_CONCURRENCY` | 2 / 8 | 16 calls ≤ 20 |
| `RETRY_BASE_MS` / `RETRY_MAX_MS` | 5000 / 60000 (floor `RETRY_MIN_MS` 1000) | Full jitter: random in [1 s, min(max, base × 2^(n−1))]; 3 failures in a row (p ≈ 0.001) still settle in ~2.5 min, under the 5-min page |
| `DELAYED_AFTER_MS` | 600000 | 10 min, before customers phone at 15 |
| `DELAYED_RETRY_INTERVAL_MS` | 60000 | Slow retry while circuit closed; probes while open |
| `DELAYED_SWEEP_INTERVAL_MS` | 10000 | DELAYED flag set 10:00–10:10 after the order's clock starts |
| `LEASE_MS` | 60000 | > 20 s call timeout + writes, 3× margin; a dead worker's order resumes within 1 min |
| `CIRCUIT_WINDOW` / `_MIN_CALLS` / `_FAILURE_RATIO` | 20 / 10 / 0.5 | Normal 10%: P(≥ 50% of 20 fail) ≈ 7×10⁻⁶ per window |
| `CIRCUIT_CONSECUTIVE_TIMEOUTS` | 5 | Normal ≈ 3×10⁻⁷ per sequence; an outage trips it ~20 s in |
| `CIRCUIT_OPEN_MS` | 30000 | Then half-open: one probe at a time per replica; success closes (DELAYED due now) |
| `WORKER_IDLE_POLL_MS` / `WORKER_IDLE_MIN_REAL_MS` | 5000 / 200 | Idle slots wake on NOTIFY from intake; this is the fallback poll, never faster than 200 ms real |
| `CS_START_HOUR` / `CS_END_HOUR` / `CS_POLL_INTERVAL_MS` | 8 / 18 / 300000 | Customer-service hours; scripted actor in automated runs |
| `REP_KEY_RETENTION_HOURS` | 96 | 3-day tablet replay + 1 day margin |
| `CHAIN_KEY_RETENTION` | while the order is online (13 months) | Manual resends have no time limit; PO unique per retailer |
| `IDENTICAL_WINDOW_MS` | 600000 | 10-minute rule |
| `REENTRY_HOLD_LOOKBACK_HOURS` | 96 | See ADR decision 10 |
| `BATCH_DEADLINE_MS` / `BATCH_INTERNAL_RETRIES` | 20000 / 3 | Answer before the chain's 30 s |
| `MAX_ORDERS_PER_BATCH` / `MAX_LINES_PER_ORDER` | 100 / 1000 | ≥2× stated maxima; protection only |
| `LOG_RETENTION_DAYS` / `METRICS_RETENTION_DAYS` | 30 / 400 | See ADR decision 14 |
| `ALERT_SCRAPE_INTERVAL_S` / `ALERT_EVALUATION_INTERVAL_S` | 5 / 5 | Real seconds; detection is measured only in the real-time window |
| `ALERT_PAGE_CIRCUIT_FOR_S` | 60 | PAGE: circuit open or half-open in a replica for 1 min |
| `ALERT_PAGE_OLDEST_UNCONFIRMED_S` | 300 | PAGE: oldest open non-HELD order > 5 min (virtual); customers phone at 15 |
| `ALERT_PAGE_INTAKE_ERRORS_FOR_S` / `ALERT_PAGE_INTAKE_P99_S` / `_FOR_S` | 120 / 2 / 120 | PAGE: intake 5xx, or p99 > 2 s, for 2 min |
| `ALERT_PAGE_INTAKE_DOWN_FOR_S` | 60 | PAGE: intake not scraped for 1 min. Also PAGE (no threshold): any DELAYED, any invariant violation |
| `ALERT_WARN_FAILURE_RATIO` / `_WINDOW_S` / `_MIN_CALLS` | 0.2 / 300 / 20 | WARN: 503 + timeout > 20% (normal 10%) while the circuit stayed closed |
| `ALERT_WARN_KNOWN_KEY_RATIO` / `_WINDOW_S` / `_MIN` | 0.15 / 900 / 20 | WARN: repeats of known keys; Step 3 replay measured 2.9% overall, ≤ 8.5% in any hour |
| `ALERT_WARN_HELD_INCREASE` / `_WINDOW_S` | 5 / 900 | WARN: HELD rising (customer service needs people). Also WARN: any 429, a relay replica down, DB gauges unreadable |
| `ALERT_PAGE_GROUP_WAIT_S` / `ALERT_WARN_GROUP_WAIT_S` / `ALERT_REPEAT_INTERVAL_H` | 5 / 30 / 4 | Alertmanager: a page goes out 5 s after it fires |
| `CLIENT_PHONE_AFTER_MS` | 900000 | Load generator: a retailer checks an accepted order 15 min after the 202 (Step 4 evidence) |

---

## Step 1 — Virtual clock and test harness
Tasks
- `src/clock`: virtual now, sleep and timeouts from `RUN_SCHEDULE` and the real run start, the
  same in every process. Each segment has its own speed.
- Certification schedule: day 1 and day 2 to 16:00 compressed; day-2 16:00–17:15 at speed 1
  (17:30 until 2026-12-28, see Step 5)
  (the stated hour plus the warehouse's return at 17:00, the replay, the drain and the
  re-entries just after the replay); tail compressed until the last tablet replay (≤3 days after creation), chain manual resends and
  customer-service hours have played out. Pick each factor so that real p99 processing × factor
  stays below the shortest client timeout (15 s), or record which client timeouts fired only
  because of compression. Record the schedule in `docs/evidence/`.
- Docker Compose: postgres, warehouse-sim (more later).
- Warehouse simulator (clock-driven): 2xx new / 409 known (atomic per number, also when a hung
  call records after our timeout); 422 with reason code + text for planted invalid orders against
  a small catalogue (deterministic, so retries and identical re-entries are rejected again);
  random failures split into quick 503 (never recorded) and hangs (recorded or not, by setting);
  429 + Retry-After above 20 concurrent; lookup with the same behaviour; scheduled outage (hang,
  lookup down, nothing recorded) plus admin start/stop; record of every number with attempt
  counts; dump endpoint.
- Load generator (clock-driven), ~7,000 orders over two days, 900 in 16:00–17:00 with ~300 in the
  last 15 minutes, ~1% planted warehouse rejections:
  - Chains: batches up to 50 orders, sizes up to ~500 lines, some structurally invalid orders;
    resend on no answer in 30 s or an error response, up to 3 times 2 min apart; then a manual
    resend later (A9); rejected orders corrected and sent with a new PO.
  - Reps: 15 s wait, retry every minute, offline replays up to 3 days old with tablet time,
    including orders already accepted whose response was lost.
  - Portal: no key; re-clicks while the page hangs (A8).
  - Drops responses after the server committed, at random.
  - Re-entries of DELAYED orders before, during and just after the operations replay; genuine
    identical top-ups (>10 min after a normal fulfilled order, and after a DELAYED order).
  - Ledger (JSONL): logical order, intent (new / retry / resend / re-entry / top-up / corrected),
    expected outcome (deliver / warehouse-reject / intake-reject), client key, every attempt and
    response, real and virtual times.
- Reconciler: joins ledger ↔ database ↔ simulator by identifier. Per logical order:
  OK = fulfilled with exactly one warehouse record; expected warehouse rejection → FAILED with
  reason; expected intake rejection → answered with reason; re-entry → CLOSED_DUPLICATE and its
  original fulfilled once (or, if its original had already FAILED, accepted and FAILED for the same
  reason, intake rule 5); top-up → released and fulfilled.
  NOT OK = LOST (intended order with no warehouse record and no visible terminal state, or a
  top-up closed as duplicate), DUPLICATED (more than one warehouse record for one intended order),
  UNEXPECTED (e.g. a valid order FAILED), UNFINISHED (still accepted/delayed/held at end of run).
  Exit non-zero on any NOT OK.

Done-check
- Clock tests: real-time and compressed segments map both ways; the 10-minute rule, the 1-minute
  rep retry, the 2-minute chain resend and a 3-day replay give the same virtual outcomes at speed
  1 and at the chosen factors.
- Reconciler self-test: planted lost + planted duplicate with matching totals → both reported,
  non-zero exit. Simulator tests: 409 on a repeat (including late record after a hang), 422
  deterministic, 429 at 21 concurrent calls.

## Step 2 — Intake (must-pass gate 2)
Tasks
- Schema: orders (order number, source, retailer, rep, client key, client ref, content hash,
  client_created_at, accepted_at, state, delayed_at, held_of, failure reason code/text,
  fulfilled_at), order lines, outbox = the relay's work queue (order number, attempts,
  next_attempt_at, lease_until; no row for a HELD order), idempotency keys
  (scope, key, outcome, order number or rejection reasons, payload hash, expires_at). Unique
  (retailer, PO) for chains; index (retailer, content hash, accepted_at).
  Client ref (`X-Client-Ref` header, `clientRef` per chain order; see `docs/api.md`) is stored
  and logged for reconciliation only and never used in any decision.
- Endpoints: single order (rep, portal); chain batch; `GET /orders/:orderNo`;
  `GET /orders?retailer=` and `?rep=` (what the app and portal list); customer-service lists
  (FAILED, HELD, DELAYED read-only for answering calls, by source).
- Intake rules exactly as above. Raise the request body limit (Fastify's default is 1 MiB) to fit
  the largest batch with margin; measure that size.
- Clock-driven purge of expired rep keys.

Done-check (tests)
- Sequential and concurrent same-key requests (rep, chain); resent batch returns identical
  per-PO outcomes, including rejections; one invalid order does not block the other 49; same PO
  twice in one batch; same PO at two retailers stays two orders; portal double click
  (sequential and concurrent) is one order; portal identical order after 10 min is a new order;
  identical keyed order with a new key within 10 min is HELD; identical order while the original
  is DELAYED is HELD, also when racing the original becoming FULFILLED; identical top-up after a
  normal fulfilled order is accepted; identical re-entry after a FAILED original is accepted.
- Batch with a forced temporary failure on order 30: orders 1–29 committed, answer 503, resend
  completes all 50 with no duplicates.
- Latency: largest batch (50 × ~500 lines) p99 ≤ 2 s; intake unaffected by a slow or hanging
  warehouse.

## Step 3 — Relay (must-pass gate 1)
Tasks
- Claim outbox work with `FOR UPDATE SKIP LOCKED` and a lease; expired leases are reclaimed.
- Warehouse relay rules and concurrency budget as above; at least 2 replicas.
- DELAYED flag at 10 min (status text changes; retries continue). The clock starts at acceptance,
  or at release for a released HELD order (`released_at`; agreed 2026-12-18): it waited visibly.
- HELD orders are never claimed. Customer service release → accepted; close → CLOSED_DUPLICATE.
- Ops commands: list DELAYED, force replay of DELAYED (sets them due now; the relay sends them
  within the budget), lookup one order (diagnostics).

Done-check
- Full two-day replay without the outage, twice: `WAREHOUSE_TIMEOUT_RECORDED_SHARE` 0 and 1.
  Reconciler OK for every order in both. Reports in `docs/evidence/`.

## Step 4 — Detection (20 pts)
Tasks
- Metrics (no order IDs as labels; cardinality is cost): intake rate, errors, latency
  histograms per endpoint; repeat submissions of known keys; oldest unconfirmed accepted order
  age (excluding HELD) from accepted_at, or released_at for a released HELD order (agreed 2026-12-18); warehouse answers by class (2xx, 409, 422, 503, timeout,
  429) and latency histogram; in-flight calls vs budget; circuit state; counts by state; invariant:
  accepted orders in no valid state.
- Structured logs with orderNo on every order line.
- Alerts → Alertmanager → local webhook receiver that logs timestamps:
  - PAGE (24/7): circuit open > 1 min; oldest unconfirmed > 5 min; any DELAYED; intake errors or
    p99 > 2 s for 2 min; invariant > 0.
  - WARN (dashboard): warehouse failure ratio above normal but circuit closed; any 429; repeat
    submissions of known keys well above normal (responses not reaching clients); HELD rising.
  - Never paged: FAILED and HELD (customer service lists).
- Dashboard: p99 not averages; accepted − fulfilled; DELAYED and HELD counts.
- Load generator logs the first user-visible problem: intake error, an order shown DELAYED, or an
  order unfulfilled 15 min after acceptance.

Done-check
- In the real-time hour with the 20-minute outage: page time earlier than the first user-visible
  problem (target: page within 5 min of outage start). Both saved in `docs/evidence/`.

Agreed 2026-12-21:
- Proof run: a peak-hour run (`tools/run/peak.sh`, schedule `peak`: day 2 15:00–16:00 at speed 10,
  16:00–17:30 real time, then speed 60; orders reaching intake 15:00–17:30; outage 16:40–17:00).
  The full certification runs stay in Step 5.
- "First user-visible problem" = the earlier of (a) what the load generator's users saw (intake
  error, DELAYED when they look, not finished 15 min after the 202) and (b) the earliest moment a
  problem was visible (first `delayed_at`, first unfulfilled `coalesce(released_at, accepted_at)` +
  15 min, first intake error in the ledger). "The page" = the sink receiving the first PAGE.
- Alert thresholds live in `src/config`; `npm run gen:alerts` writes `ops/` from them.
- HELD is excluded from the 15-minute check and from "oldest unconfirmed" (visibly on hold,
  never paged).

## Step 5 — Recovery and certification runs (20 pts + both gates)
Tasks
- `docs/RUNBOOK.md` with `tools/ops` commands: recognise the page; confirm with the lookup tool;
  during the outage, no action needed for correctness (orders are safe and visible as DELAYED);
  after the warehouse answers, force-replay DELAYED; watch the drain; run the reconciler; hand
  HELD and FAILED to customer service. Also: release/close HELD, worker crash, intake restart.
- Customer-service actor for automated runs: 08:00–18:00 virtual; decides HELD orders from the
  ledger intent (standing in for the phone call). In the live demo a person runs the commands.
- Scenarios: (a) 20-minute outage in the peak hour → page → DELAYED → warehouse back → replay →
  reconcile; (b) re-entries before, during and just after the replay → HELD → closed; genuine
  top-ups → released; (c) kill a worker mid-call → lease expiry → retry, no duplicate;
  (d) if time allows: restart Postgres mid-peak → 503s → clients resend → reconcile.

Done-check
- Certification runs (full schedule, ~7,000 orders, real-time peak hour with burst, batches,
  outage, ~1% rejections, re-entries, customer-service actor), once with recorded share 0 and
  once with 1: reconciler OK for every order. Peak-hour results reported from the real-time hour;
  schedule and compression recorded in `docs/evidence/`.

Agreed 2026-12-22:
- Operations replay in automated runs: a scripted on-call actor (`tools/oncall`, `npm run oncall`)
  follows `docs/RUNBOOK.md`: on the first PAGE, one warehouse lookup at a time, once a minute;
  when the lookup answers (200/404), `ops delayed replay` once; watch the drain to 0 DELAYED.
- Scenario (c) in both certification runs: at 16:20 a relay worker with calls in flight is
  SIGKILLed and started again 30 s later (`npm run run:kill-worker`); every order it held a lease
  on must be sent again only after the lease ran out and end finished with at most one record.
- Scenario (d) is a separate short run after the gate runs (`tools/run/dbrestart.sh`, schedule
  `dbrestart`: day 2 15:50–16:00 ×10, 16:00–16:30 real time, then ×60; Postgres down 60 s at
  16:10, no warehouse outage). Not part of the gate. It stops at 1 Jan 07:00 (changed 2026-12-28),
  after the last offline tablet that got a 503 has resent its order.
- Re-entries before / during / after the replay are reported as measured; an empty phase is
  reported, not forced.
- Detection in the certification runs is judged from the real-time window only; pages and
  problems in compressed segments are listed apart (alert windows run in real time).

Agreed 2026-12-28 (after the step was committed):
- Both certification runs can go side by side on two separate stacks (`tools/run/cert-pair.sh`,
  `NK_STACK`).
- Shorter `certification` schedule: trading days ×120 (was ×60), real time until 17:15 (was 17:30),
  tail days ×300 (was ×120). A run takes about 100 min instead of 134. The Step 5 gate runs used the
  old one.
- Accepted: at ×120 some clients may time out and resend only because of the compression. These are
  counted per segment. The pair showed another effect: a large chain batch can reach
  `BATCH_DEADLINE_MS` (about 0.17 s real) and get a 503; the chain resends it.

Agreed 2026-12-29: the reconciler accepts a re-entry that ended FAILED like its already FAILED
original. It used to expect CLOSED_DUPLICATE for every re-entry, against intake rule 5.

## Step 6 — ADR, cost, reusable asset
Tasks
- Finalise the ADR with measured numbers.
- Measure per 1,000 orders (normal and quarter-end): CPU-seconds, memory, outbox rows and
  warehouse calls per order including retries, DB bytes per order (order, lines, keys), log bytes
  and metric series.
- `docs/COST.md` (AWS eu-central-1, hosting only):
  - One AWS service per local component, with the reason (e.g. compute: EC2 or ECS on Fargate;
    Postgres: RDS for PostgreSQL; archive: an S3 archive storage class; logs/metrics: CloudWatch
    or Amazon Managed Service for Prometheus / Managed Grafana).
  - Line items: compute sized for 900/hour; queue (inside Postgres: explain); database with
    13 months online; archive for the rest of 7 years (steady-state method shown); idempotency
    keys; logs 30 days; metrics 400 days; traces (state if none).
  - Cost per 1,000 orders at normal and quarter-end volume, arithmetic shown, with the
    days-per-month assumption stated.
  - Every unit price: region, source URL, lookup date, looked up at the time of writing.
  - Incident hours reported separately (not priced).
- Reusable asset: the runbook, written so another team can adopt it.

Done-check
- Every price names eu-central-1 with URL and date; both per-1,000 figures present; every
  accepted failure mode and assumption in the ADR.

Agreed 2026-12-30:
- The database is priced in two zones (RDS Multi-AZ), because one zone could lose accepted orders.
- The reusable asset is `docs/RUNBOOK-TEMPLATE.md`; `RUNBOOK.md` is its worked example.
- The stack is always on at peak size. Normal = one day's cost ÷ 2.2 plus cost per order; quarter end =
  two days' cost ÷ 7 plus cost per order. A month is 730 hours.
- Average lines per order is assumption A15. The archive job is priced but not built.

## Step 7 — Rehearsal for the unseen change (25 pts)
- Change one setting at a time (failure rate, timeout share, recorded share, latency, outage
  length/placement, volume, burst, batch size, rejection rate, re-entry rate, concurrency limit);
  run; read the dashboard; write down what you saw and what you would change.
- Rehearse the full demo end to end.
- Cut OpenTelemetry tracing first if time runs short.
