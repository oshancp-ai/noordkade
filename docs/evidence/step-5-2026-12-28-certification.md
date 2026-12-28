# Step 5 certification runs: write-up

**Both gate runs reconciled OK.** The Postgres-restart run (scenario d, not part of the gate) first
ended NOT OK with 1 LOST order, because the run stopped before that order's client resent it. With a
later stop time it reconciled OK. Both results are in (d).

Gate 1 (zero lost orders) is decided by two full certification runs, one with
`WAREHOUSE_TIMEOUT_RECORDED_SHARE=0` and one with `=1`. Each run uses the `certification`
schedule. The warehouse outage runs 16:40–17:00 virtual. A relay worker is killed mid-call at
16:20. The customer-service actor and the scripted on-call (RUNBOOK.md) take part. Every time
below is virtual, Europe/Amsterdam, day 2 (31 Dec 2026), unless it says otherwise.

## Runs

| | Share 0 | Share 1 |
|---|---|---|
| Run ID | `step5-cert-share0-20261222-132804` | `step5-cert-share1-20261228-185118` |
| Real start → end | 2026-12-22 13:28:04 → 15:42:34 (134.5 min) | 2026-12-28 18:51:18 → 21:05:47 (134.5 min) |
| `RUN_REAL_START` | 2026-12-22T07:59:07.345Z | 2026-12-28T13:22:20.575Z |
| Reconciler | **OK 7078, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0** (exit 0) | **OK 7077, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0** (exit 0) |
| Evidence | `step-5-2026-12-22-*-share0.*` | `step-5-2026-12-28-*-share1.*` |

Reconciler console output, share 0 (`runs/step5-cert-share0-20261222-132804/reconcile.txt`):
```
  logical orders: 7078
  totals (for information only, never used to judge): intended deliveries 6955, warehouse records 6955, database orders 7052
  verdicts: OK 7078, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0

RESULT: OK, every logical order reconciled
```

### Runs that were not counted
Each one is marked `INVALID` in its run folder. None was reconciled, and none produced gate evidence.
- **`step5-cert-share0-20261222-112241`:** stopped by hand during start-up. A wrong `;` chain
  would have started share 1 even if share 0 failed.
- **`step5-cert-share0-20261222-112259`:** the lid was closed at 11:58, and the watchdog aborted
  the run after a 113 s jump in real time. Since then, `tools/run/awake.sh` also blocks
  `handle-lid-switch`.
- **`step5-cert-share1-20261222-154234`:** stopped by hand at 17:34 real for a machine shutdown,
  in the compressed tail after the real-time window. Share 1 was rerun in full on 2026-12-28.
- **`step5-cert-share1-20261228-185005`:** did not start. `start_stack` empties the tables through
  the Postgres container, which had been stopped since the shutdown. The run was started again
  after `docker compose up -d postgres`. No code was changed.

No code changed between the start of share 0 (2026-12-22 13:28) and the share 1 rerun.
`find src tools test package.json package-lock.json docker-compose.yml ops sim -newermt
'2026-12-22 13:28:00'` printed nothing on 2026-12-28 at 18:49, before the rerun. After all runs
(22:30) it prints only `tools/run/dbrestart.sh`, changed at 21:41 for (d). The gate runs don't use it.

## Schedule and compression
The schedule is `certification-2026-12-18`, from `src/config/schedules/certification.json`.
The full schedule is in `step-5-2026-12-28-schedule-certification.json`.

| Virtual (local) | Speed | Real min | What |
|---|---|---|---|
| 30 Dec 06:00–07:00 | ×120 | 0.5 | day 1 before trading |
| 30 Dec 07:00–19:00 | ×60 | 12 | day 1 trading |
| 30 Dec 19:00 – 31 Dec 07:00 | ×600 | 1.2 | night 1 |
| 31 Dec 07:00–16:00 | ×60 | 9 | day 2 before the peak hour |
| **31 Dec 16:00–17:30** | **×1** | **90** | **real time: peak hour, outage 16:40–17:00, replay, drain** |
| 31 Dec 17:30–19:00 | ×60 | 1.5 | day 2 after the peak |
| nights 2–5 (19:00–07:00) | ×600 | 4 × 1.2 | |
| tail days 3–5 (07:00–19:00) | ×120 | 3 × 6 | tablet replays, chain manual resends (A9), customer service |
| 4 Jan from 07:00 | ×120 | until the load generator is done | tail day 6: last HELD decisions |

Alert windows run in real time. Detection and peak results are therefore judged only in the ×1
window, and every PAGE and problem before it is listed as not judged. Timeouts are counted per
segment in `summary-share<N>.json` → `timeouts`. A timeout outside the ×1 segment counts as
compression-only.

| Timeouts | Share 0 | Share 1 |
|---|---|---|
| Client got no answer, real-time window | 0 | 0 |
| Relay answered but resent, real-time window | 0 | 0 |
| Compression-only (all compressed segments) | 0 / 0 | 0 / 0 |

## Peak hour (real-time window)

| | Share 0 | Share 1 |
|---|---|---|
| Orders accepted 16:00–17:00 | 880 | 880 |
| Fulfilment age, peak-hour orders (s): p50 / p95 / p99 / max | 9.0 / 1043 / 1177 / 1224 (n 865) | 8.1 / 1034 / 1181 / 1239 (n 865) |
| Largest backlog (unconfirmed orders) | 366 at 16:59:50 | 366 at 16:59:50 |
| Orders ever DELAYED / largest open at once | 121 / 106 at 17:00:10 | 121 / 106 at 17:00:10 |
| Intake p99 before the outage: `/orders`, `/chain-batches` | 25 ms, 248 ms | 25 ms, 246 ms |
| Intake p99 during the outage: `/orders`, `/chain-batches`; 5xx | 25 ms, 483 ms; 0 | 25 ms, 483 ms; 0 |
| Orders a user saw still unfulfilled at 15 min | 71 (ADR estimate ~80–90) | 69 |

The high p95 and max in fulfilment age come from orders accepted during the outage. Orders
accepted in its first minutes can't be confirmed within 15 minutes under any design: this is
an accepted failure mode in the ADR.

## Detection
| | Share 0 | Share 1 |
|---|---|---|
| Result | **PASS** | **PASS** |
| Outage start (simulator journal) | 16:40:00 | 16:40:00 |
| First PAGE | 16:42:02 `CircuitNotClosed` (122.6 s after the outage started; target ≤ 300 s) | 16:41:59 `CircuitNotClosed` (119.4 s) |
| First problem a user *could* see | 16:49:57 (DELAYED flag set) | 16:49:56 (DELAYED flag set) |
| First problem a user *did* see | 16:54:54 | 16:54:54 |
| Page lead | 474.8 s | 477.5 s |
| False pages in the window / problems before the outage | 0 / 0 | 0 / 0 |

## Scenarios
### (a) Warehouse outage → on-call replay → drain (`oncall-share<N>.jsonl`)
| | Share 0 | Share 1 |
|---|---|---|
| Page seen by on-call | 16:43:00 | 16:42:00 |
| Lookups (one at a time, one a minute) | 17 timeouts, then 404 at 17:00:08 | 18 timeouts, then an answer; replay at 17:00:08 |
| `ops delayed replay` | 17:00:08, 3 made due | 17:00:08, 3 made due |
| DELAYED open at the replay → 0 | 105 → 0 at 17:05:00 (drain 292 s) | 105 → 1 at 17:03:00 → 0 at 17:06:00 (drain 352 s) |

The ADR estimated a drain of about 3.5 min. Share 0 took 4.9 min and share 1 took 5.9 min. In share 1
all but one of the 105 orders were done within 3 min; the last one took the other 3.

### (b) Re-entries by phase and HELD decisions
| | Share 0 | Share 1 |
|---|---|---|
| Re-entries before the replay / during the drain / after the drain | 7 / 6 / 0 | 7 / 5 / 0 |
| HELD ever / closed as CLOSED_DUPLICATE / genuine top-ups released | 17 / 13 / 4 | 16 / 12 / 4 |

Every re-entry was HELD and closed, and every genuine top-up was released, never closed. The
empty "after the drain" phase is reported as measured, as agreed.

### (c) Worker killed mid-call at 16:20 (`worker-kill-share<N>.json`)
| | Share 0 | Share 1 |
|---|---|---|
| Killed | 16:20:26.9, `worker-1`, 1 call in flight, 1 leased order | 16:20:36.4, `worker-1`, 1 call in flight, 1 leased order |
| Restarted (new worker ID) | 16:20:57.1 | 16:21:06.6 |
| Leased order | NK-2026-042048, lease until 16:21:25.972 | NK-2026-055794, lease until 16:21:35.806 |
| Resent | 16:21:25.987 (15 ms after the lease ran out) → 409 known → FULFILLED, 1 warehouse record | 16:21:35.820 (14 ms after the lease ran out) → 409 known → FULFILLED, 1 warehouse record |
| Check | ok | ok |

### (d) Postgres restart (`tools/run/dbrestart.sh`, share 0, not part of the gate)
Postgres is stopped at 16:10:00 for 60 s, in real time, with no warehouse outage.

| | First run | Rerun |
|---|---|---|
| Run ID | `step5-dbrestart-20261228-210547` | `step5-dbrestart-20261228-214141` |
| Run stops at (virtual) | 31 Dec 17:30 | 1 Jan 07:00 |
| Reconciler | **NOT OK**: OK 407, **LOST 1**, others 0 (exit 1) | **OK 408**, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0 (exit 0) |
| Orders that got a 503 / later accepted | 11 / 10 | 11 / 11 |
| Evidence | `step-5-2026-12-28-*dbrestart-cut-1730.*` | `step-5-2026-12-28-*dbrestart.json` |

- **The LOST order in the first run, L-005857** (rep, key `T-REP-08-000054`): its only attempt, at
  16:10:59.737, was answered 503, so intake never accepted it. The load plan then takes the tablet
  offline until 1 Jan 06:12:40, after the first run had stopped.
- **The change:** only `STOP` in `tools/run/dbrestart.sh` (and its comments). In the rerun the tablet
  resent the order at 06:12:45. It was accepted as NK-2027-057808 and FULFILLED, with 1 warehouse
  record.
- **An answer that could not be stored (rerun):** the warehouse recorded NK-2026-057584 at 16:10:04,
  while Postgres was down. The relay sent it again at 16:11:01 with the same number, got 409 (known),
  and the order is FULFILLED with 1 warehouse record.
- **Recovery:** both workers restored their LISTEN connection at 16:11:05.
- **No page was sent.** `IntakeErrors` needs 5xx answers for 120 s, so a 60 s stop stays under it. A
  longer stop was not tested.

## Order totals
| | Share 0 | Share 1 |
|---|---|---|
| Logical orders (ledger) | 7078 (new 7000, top-up 39, corrected 26, re-entry 13) | 7077 (new 7000, top-up 39, corrected 26, re-entry 12) |
| FULFILLED / FAILED (warehouse 422) / CLOSED_DUPLICATE / rejected at intake | 6955 / 84 / 13 / 26 | 6955 / 84 / 12 / 26 |
| Warehouse calls per outbox row (mean) | 1.13 | 1.13 |
| Warehouse calls by outcome | recorded 6955, rejected 84, hang 422, 503 390, outage 68, known 1 | recorded 6754, known 202, rejected 84, hang 417, 503 396, outage 69 |
