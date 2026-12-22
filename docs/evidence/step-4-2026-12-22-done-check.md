# Step 4 done-check (2026-12-22)

**Done-check (PLAN Step 4):** "In the real-time hour with the 20-minute outage (16:40–17:00), the
page comes before the first user-visible problem; target: page within 5 minutes of the outage
start. Both times saved in `docs/evidence/`."

**Result: passed.**
- The first PAGE (`CircuitNotClosed`) reached the alert sink at **16:42:04** virtual, **124.4 s**
  after the outage started. The target is ≤ 300 s.
- The first user-visible problem came at **16:50:00**: the first DELAYED order, taken from the
  database. The page came **475.6 s** (7 min 56 s) earlier.
- No page fired before the outage, and no user-visible problem appeared before it.

`npm run run:detection` gave exit 0. A run made from the same files reconciled OK for every order
(exit 0).

## 1. The proof run, and why it ended early
| | |
|---|---|
| Run | `step4-peak-share0-20261221-101214` (`tools/run/peak.sh 0`, `WAREHOUSE_TIMEOUT_RECORDED_SHARE` 0) |
| Schedule | `peak` (`step-4-2026-12-21-schedule-peak.json`): day 2 15:00–16:00 at ×10, **16:00–17:30 real time**, from 17:30 at ×60. `RUN_REAL_START` 2026-12-21T04:43:17.551Z (virtual 15:00:00 = real 10:13:17 local time) |
| Stack | 9 containers healthy at the start (`run.log`, 10:12:38): postgres, warehouse-sim, intake, 2 workers, prometheus, alertmanager, alertsink, grafana |
| Load | the load generator sends the orders that reach intake in 15:00–17:30. The customer-service actor runs. The outage comes from the simulator's schedule: 16:40, 20 min |
| End | **aborted at 17:05:02 virtual** (real 11:24:20). The laptop lid was closed, which logind treats as a suspend. When the laptop woke at 11:25:42, the run's watchdog saw an 84 s jump in real time and stopped the run: exit 3, with `runs/<id>/INVALID` written |

**Why the detection result still stands:**
- Every event the done-check measures happened before 17:05:02: the outage (16:40–17:00), every
  page (16:42–16:50), the first user-visible problems (16:50 and 16:54), the circuit closing again
  (17:01) and both pages that resolved (17:03 and 17:04).
- Before the suspend, the virtual and real clocks agreed in every process, so all of these times
  are valid.
- The suspend only cut off the tail of the run:
  - the orders that would have reached intake between 17:05 and 17:30 were never sent
    (1,227 of the 1,362 planned logical orders were sent);
  - after the wake, the 17:30–19:00 drain ran on a clock that had jumped.
- Only one notification arrived after the cut-off: `HeldRising` WARN resolved, at 17:16:34. It
  plays no part in the result.

**Making later runs safer:** `tools/run/awake.sh` takes both the systemd and the GNOME sleep
inhibitors. That stops idle suspends, but a lid close still suspends (logind's default). The
watchdog in `tools/run/common.sh` catches it and marks the run INVALID, so a broken run cannot be
mistaken for a valid one. Keep the lid open, and the AC connected, during long runs (Step 5).

Earlier attempts, all discarded:
- `…-011027`: a suspend at 01:20, before the outage. Marked INVALID by hand.
- `…-084126`: GNOME's idle suspend on battery ignored the systemd inhibitor. The watchdog marked it
  INVALID.

## 2. Detection report
```
$ RUN_SCHEDULE=peak RUN_REAL_START=2026-12-21T04:43:17.551Z \
  npm run run:detection -- --run-id step4-peak-share0-20261221-101214 --out docs/evidence/step-4-2026-12-21-detection
**Result: PASS.** On-call was paged before any user-visible problem; page 124.4 s after the outage started (target ≤ 300 s: met).
| Outage starts (simulator journal) | 16:40:00 | configured 16:40:00, 20 min |
| First PAGE (sink received) | 16:42:04 | CircuitNotClosed |
| (b) First problem a user *could* see (DB, ledger) | 16:50:00 | delayed_at NK-2026-029942 |
| (a) First problem a user *did* see (load generator) | 16:54:54 | unfulfilled-15m NK-2026-029942 (L-006231) |
| Page lead over the earlier of (a) and (b) | 475.6 s | |
| Outage ends | 17:00:00 | |
detection exit=0
```
- **Files:**
  - `step-4-2026-12-21-detection.{json,md}`: the full report;
  - `step-4-2026-12-21-alerts.jsonl`: the 8 raw sink notifications, with real and virtual times;
  - `step-4-2026-12-21-schedule-peak.json`: the schedule.
- **Where the data came from:** the report was produced at /finish-step time (after a reboot) from
  the run's own Docker volumes. Postgres, the simulator journal and Prometheus were started with
  the run's clock environment. Intake and the workers were left stopped, so nothing changed the
  data.
- **The alerts, in order:**
  - PAGE `CircuitNotClosed`: 16:42:04 (Prometheus `startsAt` 16:41:59);
  - PAGE `OldestUnconfirmedOrder`: 16:45:04;
  - PAGE `OrdersDelayed`: 16:50:09;
  - WARN `HeldRising`: 16:59:15;
  - resolved: 17:01:04 (circuit), 17:03:09 (DELAYED), 17:04:04 (oldest).
- **Intake was not affected by the outage** (Step 2 open issue 3, measured with the relay running):
  - p99 for `/orders`: 25 ms before the outage, 25 ms during it;
  - p99 for `/chain-batches`: 248 ms before, 965 ms during;
  - 0 responses with a 5xx status during the outage;
  - the load generator saw no intake errors.

## 3. Reconciler (information only for Step 4)
```
$ npm run reconcile -- --ledger runs/step4-peak-share0-20261221-101214/ledger.jsonl \
    --db-url postgres://noordkade:noordkade@localhost:5432/noordkade --sim-url http://localhost:8090 \
    --out docs/evidence/step-4-2026-12-21-reconcile-peak.json
  logical orders: 1227
  totals (for information only, never used to judge): intended deliveries 1202, warehouse records 1202, database orders 1224
  verdicts: OK 1227, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0
RESULT: OK, every logical order reconciled
reconcile exit=0
```
- **What the database holds:**
  - FULFILLED 1,202, FAILED 11 and CLOSED_DUPLICATE 11;
  - 121 orders were DELAYED at some point. Once the warehouse came back, 118 were FULFILLED and 3
    FAILED (a warehouse 422, which is a correct outcome);
  - 11 orders were HELD; the customer-service actor closed all 11 as re-entries.
- **What the simulator recorded:**
  - 1,213 orders, 1,424 attempts, 1.17 calls per order;
  - at most 19 attempts for one order, during the outage;
  - one warehouse record per order.
- **Not a certification gate:** the run was cut short (section 1). Step 5's full runs are the
  gate.

## 4. Typecheck, tests and rule checks
```
$ npm run typecheck                       → exit 0
$ npx vitest run --reporter=verbose       (log: step-4-2026-12-22-tests.log)
 Test Files  28 passed (28)
      Tests  262 passed (262)
$ npm run test:alerts                     (log: step-4-2026-12-22-alert-rules.log)
  SUCCESS: 13 rules found
  Processing test file: /ops/prometheus/alerts.test.yml   SUCCESS
  Checking '/ops/alertmanager/alertmanager.yml'  SUCCESS
exit=0
```
New in Step 4: 37 tests.

| File | Tests | What they prove |
|---|---|---|
| `metrics/intake-metrics.test.ts` | 5 | route templates as labels, never ids; outcome counters (accepted, merged, held, rejected, conflict, known); known-key counter on a rep retry and a chain resend; `vtime` in log lines |
| `metrics/db-gauges.test.ts` | 10 | oldest age is virtual, excludes HELD, counts a released order from `released_at`; DELAYED and open counts; invariant 0 on a correct DB, 1 per planted kind, no transient violation under concurrent writes; DB down → `nk_db_gauges_ok` 0 |
| `metrics/relay-metrics.test.ts` | 3 | every answer class (2xx, 409, 422, 503, timeout, 429); in-flight back to 0 and ≤ 16 in total; cardinality bound, no order number, key or ref in any label |
| `metrics/alerts.test.ts` | 5 | committed rule, Prometheus and Alertmanager files equal `gen:alerts` output; thresholds come from `src/config`; the simulator is never scraped; alert sink lines |
| `loadgen/problems.test.ts` | 9 | intake error (5xx or no answer); ACCEPTED → DELAYED counted (the regression); unfulfilled at 15 min; HELD and FULFILLED at 15 min are not problems |
| `run/judge.test.ts` | 5 | pass and fail cases of page versus first problem; false pages; the 5-minute target |
| `worker/lease-circuit.test.ts` | (changed) | circuit gauge and transitions closed → open → half-open → closed |

The promtool unit tests (`ops/prometheus/alerts.test.yml`) cover:
- the circuit not closed for 55 s gives no page, 60 s pages, and a circuit that closes again does
  not page;
- an oldest unconfirmed order of 301 s pages;
- DELAYED pages, HELD does not;
- p99 > 2 s and 5xx, each for 2 minutes;
- an invariant violation;
- a 10% failure ratio does not warn and 25% does, with no warning just after an outage;
- a 429 warns;
- a known-key ratio of 3% does not warn and 30% does.

## 5. The code is the code being committed
No file under `src/`, `tools/`, `sim/`, `test/` or `ops/`, and none of the Compose, Docker or
package files, changed after the run started at 10:12:38 on 2026-12-21. Running
`find … -newermt '2026-12-21 10:12'` lists only `tools/run/awake.sh`, which was saved at 10:12:14,
before the start.
