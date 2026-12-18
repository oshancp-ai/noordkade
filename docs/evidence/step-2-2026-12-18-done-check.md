# Step 2 done-check: intake (2026-12-18)

Node v22.15.0, Vitest 5.1.2, Postgres 18.1 (Docker Compose). Full verbose output:
`step-2-2026-12-18-tests.log` (`npx vitest run --reporter=verbose`: 16 files, **193 tests
passed, 0 failed**, 5.54 s). `npm run typecheck`: clean.
Intake tests run against real Postgres: each test file gets its own throwaway database
(`test/db/helpers.ts`). Virtual time is moved exactly with a fake real-time source at speed 1.

## 1. Idempotency and hold paths (`test/intake/{single,hold,batch}.test.ts`)
| Done-check item | Test |
|---|---|
| Same key, sequential (rep) | a sequential retry returns the stored outcome unchanged: one order, one outbox entry |
| Same key, concurrent (rep) | 20 concurrent requests with the same key give one order and the same order number in every answer |
| Same key, sequential and concurrent (chain) | a resent batch returns identical per-PO results…; the same batch resent concurrently 5 times gives one order per PO |
| Resent batch: identical per-PO outcomes, rejections included | a resent batch returns identical per-PO results, rejections included, with no new orders (also at +16 h, the manual resend) |
| One invalid order does not block the other 49 | one invalid order does not block the other 49 |
| Same PO twice in one batch | the same PO twice in one batch is one order; both results carry its number |
| Same PO at two retailers | the same PO at two retailers stays two orders |
| Portal double click, sequential and concurrent | a sequential double click is one order; 10 concurrent clicks are one order |
| Portal identical order after 10 min | an identical portal order after 10:01, the first already fulfilled normally, is a new order |
| Identical keyed order, new key, within 10 min → HELD | 5a: … HELD, with heldOf and no outbox entry; 5a concurrent: 10 identical orders under 10 keys → 1 accepted, 9 HELD |
| Identical order while the original is DELAYED → HELD | 5b: … HELD (keyed and portal); 5b concurrent: 10 re-entries at once, all HELD, none sent |
| …also when racing the original becoming FULFILLED | a re-entry racing the DELAYED original becoming FULFILLED is HELD every time (50 races) |
| Identical top-up after a normal fulfilled order → accepted | a genuine identical top-up more than 10 minutes after a normally fulfilled order is accepted and sent |
| Identical re-entry after a FAILED original → accepted | an identical re-entry after a FAILED original is accepted (keyed, and portal within 10 minutes) |

Also covered:
- same key with different contents gives 409 `KEY_CONFLICT`, and for a chain a "rejected" result;
  the stored outcome is unchanged;
- a 3-day tablet replay returns the stored outcome;
- a 5c hold after a DELAYED original was fulfilled;
- a PO reused with different contents is rejected;
- a corrected chain order under a new PO within 10 minutes is HELD, never merged;
- rule boundaries at 9:59, 10:00 and 10:01, and the 96 h lookback (`pure.test.ts`).

## 2. Batch with a forced temporary failure on order 30
Test: "a forced temporary failure on order 30 commits 1-29, answers 503, and the resend completes
all 50 without duplicates".
- The test fault hook throws a connection error (`08006`) inside order 30's transaction on every
  internal retry: 1 attempt plus `BATCH_INTERNAL_RETRIES` = 3.
- The first answer is `503 TEMPORARILY_UNAVAILABLE`, and the database holds exactly POs 1–29.
- The resend, with the hook off, answers 200 with all 50 accepted. Orders 1–29 keep their
  original order numbers. There are 50 orders and 50 outbox rows in total.

Also:
- An unexpected (non-temporary) error answers 503, never "rejected".
- An order that stalls past `BATCH_DEADLINE_MS` (20 s virtual) gets a 503 in time; its late
  commit is returned unchanged on the resend.

## 3. Latency (`npm run bench:intake`, intake in Docker, real time)
Raw: `step-2-2026-12-18-intake-latency-normal.json` and `…-intake-latency-warehouse-outage.json`.
30 batches of each kind; 300 single orders at concurrency 4. All values in ms.

| Request | Normal p50 / p99 / max | Warehouse outage + 20 hanging calls: p50 / p99 / max |
|---|---|---|
| Single order (1–20 lines) | 4 / 9 / 11 | 3 / 17 / 18 |
| Chain batch, 50 orders × 1–15 lines | 131 / 256 / 256 | 126 / 225 / 225 |
| **Chain batch, 50 × 500 lines (2,026,153 bytes)** | **497 / 700 / 700** | **456 / 615 / 615** |
| Resend of a committed 50-order batch | 31 / 103 / 103 | 51 / 96 / 96 |

- **Largest batch p99 ≤ 2 s:** 700 ms. The in-process test `latency.test.ts` also checks it (all
  5 runs under 2 s).
- **Intake unaffected by a slow or hanging warehouse:**
  - The second run started a simulator outage and held all 20 warehouse slots with hanging calls;
    a lookup during it got no answer. The p99s did not get worse.
  - Intake has no path to the warehouse: the guard test "intake never calls the warehouse: no
    worker, simulator or warehouse URL in src/intake".
  - Step 3 measures it again with the relay running.

## 4. Body limit
- Fastify's default is 1 MiB. `INTAKE_BODY_LIMIT_BYTES` is 10 MiB.
- Measured at about 82 bytes per line, the protection limits (100 × 1,000 lines) need about
  8.2 MB, and the stated maximum (50 × 500) is 2.03 MB.
- Tests:
  - 50 × 500 lines (more than 1 MiB) is accepted;
  - over 10 MiB is answered 413 `PAYLOAD_TOO_LARGE`;
  - 1,000 lines are accepted, 1,001 rejected.

## 5. Certification schedule speeds (open item from Step 1): confirmed unchanged
The rule is real p99 × speed must stay under the client's timeout: 15 s for reps and the portal,
30 s for chains. The p99s used are the worse of the two runs.

| Segment speed | Single order (p99 17 ms) | Batch ≤ 26 orders outside the burst (≤ p99 256 ms) | Resend batch (p99 103 ms) |
|---|---|---|---|
| 60 (day 1, day 2 except the window) | 1.0 s | ≤ 15.4 s | 6.2 s |
| 120 (tail days: manual resends, corrections) | 2.0 s | n/a (no new batches) | 12.4 s |
| 600 (nights: replays and polls only) | 10.2 s | n/a | n/a |

50 × 500-line batches only run in the real-time window: 700 ms × 1. The provisional speeds in
`step-1-2026-12-17-schedule.md` stand. Step 5 checks the certification runs' ledgers for any
client timeout caused only by compression.

## 6. First real load-generator run: intake only
- **Command:** schedule `{"from":"2026-12-31T15:58:00+01:00","speed":5}` for intake and the load
  generator, then
  `RUN_ID=step2-intake-only npm run loadgen -- --from 2026-12-31T16:00:00+01:00 --to 2026-12-31T17:00:00+01:00 --stop-at 2026-12-31T17:45:00+01:00`.
  The run covers everything that reaches intake in day 2 16:00–17:00. The plan summary is in
  `step-2-2026-12-18-intake-only-plan-summary.json`.
- **Ledger:**
  - 878 logical orders (rep 386, chain 330, portal 162): 874 new, 1 top-up and 3 corrections;
  - 896 attempts: 878 sends, 12 retries and 6 portal re-clicks;
  - answers: 566 × 202, 327 accepted and 3 rejected in 200 batch answers;
  - no 503, no client timeout;
  - 18 answers were dropped by the client and resent; every logical order got exactly one order
    number;
  - answer time (virtual ÷ 5): single orders p50 12 / p99 22 ms; batches p50 90 / p99 435 ms.
- **Reconciler:** `npm run reconcile -- --ledger runs/step2-intake-only/ledger.jsonl --db-url … --intake-only`
  gave **OK 878, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0; exit 0**. Report:
  `step-2-2026-12-18-reconcile-intake-only.json`.
- **Limits of this run:**
  - With no relay, nothing is fulfilled, nobody sees DELAYED, and so no re-entries happen.
  - The one top-up was accepted because its original lies outside the slice.
  - Holds, re-entries and the full reconciliation are proven by the tests above, and by Step 3
    and Step 5 runs.

## Stack
```
SERVICE         IMAGE                     STATUS
intake          noordkade-intake          Up 6 seconds (healthy)
postgres        postgres:18.1-alpine      Up 23 hours (healthy)
warehouse-sim   noordkade-warehouse-sim   Up 27 minutes (healthy)
```
