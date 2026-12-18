# Step 1 done-check (2026-12-18)

Node v22.15.0, Vitest 5.1.2. Full verbose output: `step-1-2026-12-18-tests.log`
(`npx vitest run --reporter=verbose`: 9 files, **112 tests passed, 0 failed**, 5.59 s).
`npm run typecheck`: clean.

## 1. Clock tests
Command: `npx vitest run test/clock test/loadgen/clients.test.ts --reporter=verbose` → 4 files, 63 passed.

- **Real-time and compressed segments map both ways:** `test/clock/mapping.test.ts`
  ("maps real to virtual and back at every segment, both ways", "is continuous and monotonic
  across segment boundaries", "runs each segment at its own speed").
- **The same virtual outcomes at speed 1 and at the chosen factors:** each rule runs at speed 1
  and from four start points in the certification schedule: 10:00 day 1 (speed 60), 18:55 day 1
  (60 → 600), 15:55 day 2 (60 → 1) and 17:25 day 2 (1 → 60).
  - The four rules are the 10-minute rule, the rep retry every minute after 15 s, the chain
    resend 2 min apart ×3, and the 3-day tablet replay. They are tested on the clock
    (`test/clock/timing-rules.test.ts`).
  - The rep retry, chain resend and 3-day replay are also tested again through the real
    load-generator clients (`test/loadgen/clients.test.ts`).
- **Real timers:** "fires real timers at the virtual time and never early (speed 600)".
- **Timer lag per speed:** see `step-1-2026-12-17-schedule.md`. The worst case is 1.2 s virtual at speed 600.

## 2. Reconciler self-test
Command: `npx vitest run test/reconcile` → 17 passed. The CLI was also run on both fixtures:

```
$ npm run -s reconcile -- --ledger test/reconcile/fixtures/planted/ledger.jsonl \
    --db-file test/reconcile/fixtures/planted/db.json \
    --sim-file test/reconcile/fixtures/planted/warehouse-dump.json \
    --out docs/evidence/step-1-2026-12-18-reconcile-selftest-planted.json
  logical orders: 7
  totals (for information only, never used to judge): intended deliveries 4, warehouse records 4, database orders 6
  verdicts: OK 5, LOST 1, DUPLICATED 1, UNEXPECTED 0, UNFINISHED 0
NOT OK (by identifier):
  LOST       ref=L-B source=chain intent=new key=PO-B orderNos=[N-0002] states=[] records=0: answered with order number(s) N-0002 that are not in the database
  DUPLICATED ref=L-C source=portal intent=new key=- orderNos=[N-0003,N-0004] states=[FULFILLED,FULFILLED] records=2: 2 warehouse records for one intended order
RESULT: NOT OK
EXIT=1

$ npm run -s reconcile -- --ledger test/reconcile/fixtures/ok/ledger.jsonl ... (ok fixture)
  totals (for information only, never used to judge): intended deliveries 4, warehouse records 4, database orders 6
  verdicts: OK 7, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0
RESULT: OK, every logical order reconciled
EXIT=0
```

The planted and the clean set have the same totals, yet only the planted set fails, and it names
both orders. Reports: `step-1-2026-12-18-reconcile-selftest-{planted,ok}.json`.

## 3. Simulator tests
Command: `npx vitest run test/sim --reporter=verbose` → 17 passed. Passed 5 times in a row on 2026-12-17.

| Done-check item | Test |
|---|---|
| 409 on a repeat | records a new order (201) and answers 409 to the same order number again |
| 409 after a hang that recorded | a hung call that recorded answers 409 to our retry after the timeout |
| Late record after a hang | a hung call that records LATE, after our retry recorded, leaves exactly one record |
| 422 deterministic | rejects UNKNOWN_PRODUCT / PRICE_MISMATCH / PROMOTION_INVALID deterministically: same order, retry and identical re-entry |
| 429 at 21 concurrent | answers 429 with Retry-After to the 21st concurrent call, and frees slots of abandoned calls (A5) |
| Timeout share 0 and 1 | with WAREHOUSE_TIMEOUT_RECORDED_SHARE=0 every hang never records; =1 every hang records |

Also covered: outage (nothing recorded, lookup down), the scheduled outage window, a quick 503
records nothing, lookup 200/404, and journal replay after a restart.

## Stack
```
$ docker compose ps
SERVICE         IMAGE                     STATUS
postgres        postgres:18.1-alpine      Up 15 hours (healthy)
warehouse-sim   noordkade-warehouse-sim   Up 15 hours (healthy)
```
Smoke test of the container in real time (2026-12-17): POST answered 201 and then 409, each after
about 8.0 s; the lookup answered 200 and 404; the record was still there after a restart.

## Measured for Step 2
Largest planned chain batch body: **1,856,187 bytes**. That is batch B-00297, 50 orders with
22,523 lines. The next largest is 328 KB. The largest single order is about 3.3 KB of lines.
Fastify's 1 MiB default is too small. The worst case of 50 × 500 lines is about 2.1 MB.
