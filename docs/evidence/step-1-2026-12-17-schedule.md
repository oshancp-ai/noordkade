# Step 1 evidence: run schedule, compression and load plan (2026-12-17)

Status: **provisional**. The speeds below are chosen before intake exists. Step 2 measures real
intake p99 and records the final schedule (see "Open for Step 2").

## Virtual calendar
- Day 1 = Wed 30 Dec 2026, day 2 = Thu 31 Dec 2026, Europe/Amsterdam (+01:00).
- No weekends or holidays in the simulated timeline (A11): 1-4 Jan are treated as working days
  for customer service (08:00-18:00).
- Outage (A1): day 2 16:40-17:00 (`WAREHOUSE_OUTAGE_START`, `WAREHOUSE_OUTAGE_MINUTES`).

## Certification schedule (`src/config/schedules/certification.json`)
Speed = virtual ms per real ms. Real minutes are measured up to 4 Jan 12:00.

| Virtual from | Virtual to | Speed | Real min | What happens |
|---|---|---|---|---|
| 2026-12-30 06:00 | 2026-12-30 07:00 | 120 | 0.5 | day 1 before trading |
| 2026-12-30 07:00 | 2026-12-30 19:00 | 60 | 12.0 | day 1 trading |
| 2026-12-30 19:00 | 2026-12-31 07:00 | 600 | 1.2 | night 1 |
| 2026-12-31 07:00 | 2026-12-31 16:00 | 60 | 9.0 | day 2 before the peak hour |
| **2026-12-31 16:00** | **2026-12-31 17:30** | **1** | **90.0** | **real time: peak hour, outage 16:40-17:00, recovery, replay, drain, re-entries** |
| 2026-12-31 17:30 | 2026-12-31 19:00 | 60 | 1.5 | day 2 after the peak |
| 2026-12-31 19:00 | 2027-01-01 07:00 | 600 | 1.2 | night 2 |
| 2027-01-01 07:00 | 2027-01-01 19:00 | 120 | 6.0 | tail day 3: tablet replays, chain manual resends (A9), customer service |
| 2027-01-01 19:00 | 2027-01-02 07:00 | 600 | 1.2 | night 3 |
| 2027-01-02 07:00 | 2027-01-02 19:00 | 120 | 6.0 | tail day 4 |
| 2027-01-02 19:00 | 2027-01-03 07:00 | 600 | 1.2 | night 4 |
| 2027-01-03 07:00 | 2027-01-03 19:00 | 120 | 6.0 | tail day 5: last tablet replays (planned last send 3 Jan 13:57) |
| 2027-01-03 19:00 | 2027-01-04 07:00 | 600 | 1.2 | night 5 |
| 2027-01-04 07:00 | open | 120 | 2.5 | tail day 6: customer service decides the last HELD orders |

Total ≈ **140 real minutes** per certification run, of which 90 are the real-time window.
The real-time window runs 16:00-17:30 rather than 16:00-17:00 (decision 3, agreed 2026-12-17):
the warehouse returns at 17:00, so the replay, the drain (~3.5 min, ADR) and re-entries just
after the replay must also run at real speed.

## Why these speeds, and what compression may break
- Rule from PLAN Step 1: real p99 processing × speed must stay below the shortest client timeout,
  or every client timeout fired only because of compression is recorded.
  - Rep app 15 s: allows real p99 of 250 ms at speed 60 and 125 ms at speed 120.
  - Chain 30 s: allows 500 ms per batch at speed 60. Outside the burst, batches carry ≤ 26
    orders (plan below); the 50-order batches fall in the real-time window.
  - Nights run at 600 and carry no new orders; only status polls, tablet replays and slow retries run then.
- The warehouse's 8 s latency, the 20 s call timeout, the client intervals and the 10-minute
  rule are all virtual, so they are unchanged by compression (proven by the clock tests).
- Alert windows (Prometheus) run in real time: detection and peak results are taken only from
  the real-time window (ADR, test-only failure mode).

## Measured timer lag (`npm run clock:lag -- --samples 300 --speeds 1,60,120,600`)
Real timers fire late by ≤ 2 ms; in virtual time that is lag × speed.

| Speed | Real lag p99 / max (ms) | Virtual lag p99 / max (ms) |
|---|---|---|
| 1 | 1 / 1 | 1 / 1 |
| 60 | 2 / 2 | 120 / 120 |
| 120 | 2 / 2 | 240 / 240 |
| 600 | 1 / 2 | 600 / 1200 |

The worst case, 1.2 s virtual at night, is well below the shortest client interval (15 s). Measured on
Node v22.15.0, 2026-12-17T13:18Z.

## Load plan (`RUN_ID=step-1-plan npm run loadgen -- --plan-only`, seed 20261231)
| Measure | Value |
|---|---|
| New orders by creation time (A10) | 7,000 (day 1: 3,150) |
| Created day 2 16:00-17:00 / 16:45-17:00 | 900 / 300 |
| Reaching intake 16:00-17:00 / 16:45-17:00 (chain orders wait for their batch, ≤ 30 min) | 874 / 309 |
| Logical orders incl. top-ups | 7,039 (+26 corrections sent after a rejection) |
| Source mix (A14) | rep 3,440 · chain 2,184 · portal 1,415 |
| Expected outcome | deliver 6,929 · warehouse-reject 84 (1.2 %) · intake-reject 26 |
| Planted warehouse faults | price 22 · unknown product 20 · discontinued 16 · quantity 15 · promotion 11 |
| Planted structural faults (chain) | quantity ≤ 0 7 · product code missing 7 · negative price 6 · no lines 6 |
| Chain batches | 327; max 50 orders (two full batches in 16:45-17:00, one of 50 × 400-500 lines); mean 6.7 |
| Max lines per order | 500 |
| Offline tablet replays / lost-answer replays | 81 / 33 (all ≤ 3 days after creation) |
| Portal double clicks | 53 |
| Genuine top-ups | 39 (≥ 5 after orders the outage delays) |
| Re-entries | not planned: a rep or retailer re-enters only after seeing DELAYED (`LOAD_REENTRY_RATE` 0.15) |

Client behaviour settings and rates are logged in each run's ledger (`run-started` event).

## Open for Step 2
- Measure real intake p99 (single order, 50-order batch, 50 × 500-line batch) and confirm or
  lower the daytime speeds; record the final schedule here or in a Step 2 evidence file.
- The first real load-generator run happens at the end of Step 2 (no intake before that).
