# Step 3 done-check (2026-12-20)

**Done-check (PLAN Step 3):** "Full two-day replay without the outage, twice:
`WAREHOUSE_TIMEOUT_RECORDED_SHARE` 0 and 1. Reconciler OK for every order in both. Reports in
`docs/evidence/`."

**Result: passed.** Both runs reconciled OK for all 7,065 logical orders, with reconciler exit 0.
The run write-up, with the schedule, settings, counts and limits, is
`step-3-2026-12-20-replays.md`.

## 1. The two replays
| Run | Command | Reconciler output | Report |
|---|---|---|---|
| `step3-share0-20261220-100210` | `tools/run/replay.sh 0` | `verdicts: OK 7065, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0` / `RESULT: OK, every logical order reconciled` | `step-3-2026-12-20-reconcile-share0.json` |
| `step3-share1-20261220-105539` | `tools/run/replay.sh 1` | `verdicts: OK 7065, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0` / `RESULT: OK, every logical order reconciled` | `step-3-2026-12-20-reconcile-share1.json` |

- **Each report** is in full mode (ledger ↔ database ↔ simulator dump) and has `"ok": true`.
  Totals: intended deliveries 6,955, warehouse records 6,955, database orders 7,039. The totals
  are for information only.
- **The code is the code being committed.** No file under `src/`, `tools/`, `sim/` or `test/`,
  and none of the Compose, Docker or package files, changed after the first run started
  (`find … -newermt '2026-12-20 10:02'` returns nothing).
- **Run schedules:** `src/config/schedules/replay.json`; the segments are in
  `step-3-2026-12-20-summary-share{0,1}.json`.

## 2. Re-check of the share-1 run at /finish-step time
The stack still held the share-1 run's database and simulator journal. The reconciler was run
again on them:

```
$ npm run reconcile -- --ledger runs/step3-share1-20261220-105539/ledger.jsonl \
    --db-url postgres://noordkade:noordkade@localhost:5432/noordkade --sim-url http://localhost:8090 --out <scratch>
  logical orders: 7065
  totals (for information only, never used to judge): intended deliveries 6955, warehouse records 6955, database orders 7039
  verdicts: OK 7065, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0
RESULT: OK, every logical order reconciled
exit=0
```

## 3. Typecheck and tests
```
$ npm run typecheck        → tsc --noEmit -p tsconfig.json, exit 0
$ npx vitest run --reporter=verbose   (log: step-3-2026-12-20-tests.log)
 Test Files  22 passed (22)
      Tests  225 passed (225)
```

There are 32 new tests in `test/worker`:

| File | Tests | What they prove |
|---|---|---|
| `pure.test.ts` | 9 | backoff jitter bounds; circuit ratio and consecutive-timeout trips; 429 ignored; one probe at a time |
| `relay.test.ts` | 8 | 201/409 → FULFILLED; 422 → FAILED, sent once; 503 retried with the same number; timeouts at share 0 and 1; late record; HELD never claimed; lookup |
| `budget.test.ts` | 2 | 200 orders on 2 replicas: each sent once, the simulator's peak in flight is exactly 16, no 429. With a limit of 10: 429 honoured, all FULFILLED |
| `lease-circuit.test.ts` | 3 | a dead worker's lease reclaimed at share 0 and 1, one record; outage → circuit open, probes only, recovery |
| `cs-delayed.test.ts` | 8 | DELAYED at 10:00, not 9:59; the clock runs from the release; release and close; 409/404; 20 concurrent release-vs-close races; ops list and replay |
| `csactor.test.ts` | 2 | working hours; decisions from the ledger |

## 4. Stack
```
$ docker compose ps
noordkade-intake-1 Up (healthy)
noordkade-postgres-1 Up (healthy)
noordkade-warehouse-sim-1 Up (healthy)
noordkade-worker-1 Up (healthy)
noordkade-worker-2 Up (healthy)
```
