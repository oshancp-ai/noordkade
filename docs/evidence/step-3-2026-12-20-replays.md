# Step 3 evidence: full two-day replays without the outage (2026-12-20)

**Done-check:** "Full two-day replay without the outage, twice: `WAREHOUSE_TIMEOUT_RECORDED_SHARE`
0 and 1. Reconciler OK for every order in both."
**Result: both runs OK for every logical order. Reconciler exit code 0 both times.**

## How the runs were made
- **Command:** `tools/run/replay.sh 0`, then `tools/run/replay.sh 1`. Each run:
  - empties the order tables;
  - starts the stack fresh on one shared clock: postgres, warehouse-sim, intake and 2 workers
    (8 slots each);
  - runs the load generator and the customer-service actor;
  - waits until no order is open;
  - then reconciles in full mode: ledger ↔ database ↔ simulator dump, by identifier.
- **Schedule:** `src/config/schedules/replay.json`, the certification schedule with day 2
  16:00–17:30 at speed 10 instead of 1 (agreed 2026-12-18; Step 3 measures no detection or peak
  timing). Virtual time ran from 30 Dec 06:00 until the last client finished on 3 Jan 13:02.
  Each run took about 53 real minutes.
- **Warehouse:** latency 8 s, failure rate 10% (half timeouts, half quick 503s), hang 60 s,
  20-call limit, about 1% planted rejections, `WAREHOUSE_OUTAGE_MINUTES=0`. The recorded share
  was 0 in the first run and 1 in the second.
- **Load:** seed 20261231. 7,000 new orders, 39 genuine top-ups and 26 corrected chain orders
  make 7,065 logical orders. By source: rep 3,440, chain 2,184, portal 1,415. The plan also
  includes 327 chain batches, offline tablet replays up to 3 days late, lost answers, and
  portal re-clicks.

| | Run share 0 (`step3-share0-20261220-100210`) | Run share 1 (`step3-share1-20261220-105539`) |
|---|---|---|
| Reconciler | **OK 7,065**; LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0; exit 0 | **OK 7,065**; LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0; exit 0 |
| Report | `step-3-2026-12-20-reconcile-share0.json` | `step-3-2026-12-20-reconcile-share1.json` |
| Orders in the database | 7,039: 6,955 FULFILLED, 84 FAILED | 7,039: 6,955 FULFILLED, 84 FAILED |
| Warehouse records | 6,955: one per fulfilled order | 6,955: one per fulfilled order |
| Rejected at intake (planted structural faults) | 26, answered with reasons | 26 |
| FAILED by warehouse reason | price 22, unknown product 20, discontinued 16, quantity 15, promotion 11 | the same |
| Warehouse calls | 7,852: recorded 6,955, known (409) 1, rejected 84, 503 390, hung 422 | 7,852: recorded 6,757, known (409) 198, rejected 84, 503 396, hung 417 |
| Late records after our retry (no-ops) | 0 (hung calls never record at share 0) | 212 |
| Calls per order (outbox rows) | mean 1.115; 1: 6,325, 2: 628, 3: 73, 4: 13 | mean 1.115; 1: 6,313, 2: 651, 3: 66, 4: 7, 5: 1, 6: 1 |
| Fulfilment time from acceptance (virtual) | p50 9.1 s, p95 30.7 s, p99 37.3 s, max 81.6 s | p50 9.1 s, p95 30.5 s, p99 35.6 s, max 78.6 s |
| DELAYED (10 min) / HELD / circuit transitions | 0 / 0 / 0 | 0 / 0 / 0 |
| Client answers (ledger) | 5,056 × 202, 2,238 accepted and 26 rejected in batch answers; no 503, no client timeout | the same |
| Summary file | `step-3-2026-12-20-summary-share0.json` | `step-3-2026-12-20-summary-share1.json` |

Share 1 shows the timeout path doing its job. Every hung call recorded the order at some moment
between 8 and 60 s:
- in 198 cases that was before our retry, so the retry got 409, which counts as FULFILLED;
- in 212 cases our retry had already recorded it, so the late record did nothing.

Either way there is exactly one record per order. Share 0 shows the other extreme: no hung call
recorded, and every retry recorded the order (201).

## Client timeouts caused only by compression (PLAN Step 1 asks for these)
- **One, in the share-0 run.** Order `NK-2027-021193`, 3 Jan 05:09 virtual, in a night segment
  at speed 600.
  - The simulator recorded it 8.4 s after the call (virtual). The 201 did not reach the worker
    within the 20 s timeout: that is 14 ms against 33 ms of real time.
  - The relay retried with the same number and got 409, which counts as FULFILLED. There is one
    record.
  - No reconciliation effect. This is the only 409 at share 0.
- **None on the client side.** No load-generator client saw a timeout or a 503 in either run.

## What these runs do not exercise
- **With no outage, no order reached 10 minutes unfulfilled.** The worst was 82 s. So no order
  went DELAYED, no client re-entered one, and nothing was HELD. The customer-service actor ran
  but had nothing to decide.
- **All 39 top-ups were accepted directly,** because their originals were fulfilled normally.
- **Where those paths are proven instead:**
  - the DELAYED flag, the hold rule, release and close (including racing each other), the
    circuit breaker and lease reclaim are proven by tests (`test/worker/*`, `test/intake/hold.test.ts`);
  - in real runs they are proven by the Step 5 certification runs with the 20-minute outage.
