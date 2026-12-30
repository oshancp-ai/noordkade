# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Noordkade order intake service

Certification project (Gapstars AI Academy, Engineers track T3). Order intake for a Benelux
distributor that must survive quarter end without losing or duplicating orders.
Client brief: `docs/brief.pdf`. Requirements are final: no further questions to the client.

## Read before working
- `docs/PLAN.md`: steps in order, each with a done-check. Work on ONE step at a time.
- `docs/REQUIREMENTS.md`: brief, all client answers, assumptions A1–A15.
- `docs/adr/0001-order-intake-architecture.md`: decisions, numbers, accepted failure modes.

## Architecture (big picture)
Target layout is in `docs/PLAN.md` ("Repo layout"); build it step by step, not ahead of the plan.
- Flow: client → `src/intake` commits order + lines + outbox row in one Postgres transaction →
  202 with the order number. `src/worker` relay replicas claim outbox rows with
  `FOR UPDATE SKIP LOCKED` and a lease (`LEASE_MS` > call timeout; expired leases are reclaimed),
  call the warehouse and store the outcome. Clients see outcomes only through the status
  endpoints (`GET /orders/:orderNo`, lists). There is no push.
- DELAYED is a flag (`delayed_at`) on an unfulfilled order, not a separate queue: retries
  continue. HELD orders are never claimed by the relay until customer service releases them.
- Duplicate protection has several layers: per-source idempotency keys (chain retailer+PO kept 13 months;
  rep tablet order ID kept 96 h; portal has no key) → advisory lock on (retailer, content hash),
  shared by all sources → hold rule → warehouse 409 for a known order number.
- The test harness is part of the deliverable. `src/clock` runs every process (service, worker,
  `sim/warehouse`, `tools/loadgen`, tools) from one `RUN_SCHEDULE`. The load generator writes a
  JSONL ledger. `tools/reconcile` joins ledger ↔ DB ↔ simulator by identifier and exits non-zero
  on LOST / DUPLICATED / UNEXPECTED / UNFINISHED.
- Alert windows run in real time even in compressed segments, so detection and peak results
  count only from the real-time window (day 2, 16:00–17:15 in `certification`).

## Must-pass invariants (never break these)
1. Zero lost orders: every intended order ends fulfilled, or visibly finished with a reason
   (FAILED by warehouse 422, CLOSED_DUPLICATE, rejected at intake with the reason returned).
   Nothing is ever just missing. Proven by reconciling order by order by identifier, never totals.
2. Zero duplicate deliveries: at most one warehouse record per intended order, under retries,
   double submits, batch resends, replays and re-entries of delayed orders. Proven by test.
3. A genuine top-up must always go through (a HELD top-up is released, never closed).

## Stack
Node.js + TypeScript, Fastify, `pg`, `prom-client`, `pino`, Vitest, Docker Compose,
Prometheus, Grafana, Alertmanager. Postgres is both the order store and the work queue
(`SELECT ... FOR UPDATE SKIP LOCKED`). No separate broker. Local Docker only.
Pin exact dependency versions.

## Hard rules
- ALL time comes from `src/clock`. Never use `Date.now()`, `new Date()` for current time,
  `setTimeout`/`setInterval` for business timing, or SQL `now()`; pass times into SQL.
- Intake NEVER calls the warehouse. Commit order + lines + outbox entry, return 202.
- The Noordkade order number is generated once at intake and reused on every warehouse attempt.
- Intake validates structure only. Never check product codes, prices or promotions (warehouse owns them).
- Chain batch: one transaction and one result per order; stored outcomes returned unchanged on
  resend. A temporary failure answers 503 for the whole batch after committing the rest; it is
  NEVER reported as "rejected".
- Warehouse answers: 2xx or 409 → FULFILLED; 422 → FAILED with reason, no retry; 503 and timeout →
  retry with same order number; 429 → wait Retry-After (not a circuit-breaker failure; raise a
  warning). Lookup is diagnostics only.
- Every timeout behaviour is tested at both `WAREHOUSE_TIMEOUT_RECORDED_SHARE` 0 and 1.
- Fastify's default 1 MiB body limit is too small for a 50 × ~500-line batch: raise it to the
  measured size with margin.
- Never more than 16 concurrent warehouse calls in total (warehouse limit 20; 4 kept for diagnostics).
- "Failed" is ONLY for warehouse rejections. Unreachable orders become DELAYED and keep retrying.
- Identical re-entries are HELD per the intake rules in `docs/PLAN.md`; never merged, never rejected.
  Only the portal's 10-minute double click is merged into the first order.
- Order age (DELAYED, age alerts) is measured from our `accepted_at`, or from `released_at` for a
  released HELD order; never from the tablet's `client_created_at`. The hold rule uses `accepted_at`.
- Status texts live only in `src/status`. Every tunable lives only in `src/config`.
- Never use order numbers or other per-order IDs as metric labels. Every log line about an order
  includes `orderNo` (and the client key when known).
- Every idempotency and hold path has a test, including CONCURRENT requests.
- Never state that a gate passes without reconciler output from a real run in `docs/evidence/`.
- Never invent unit prices. AWS eu-central-1 only, each with source URL and lookup date. Cost per
  1,000 orders is hosting only; incident hours are reported separately.
- A change to a requirement-driven default needs the matching update in REQUIREMENTS.md and the ADR.

## Workflow
- Start each step in plan mode, propose the approach, wait for approval, then implement.
- Finish a step by running its done-check and reporting the result with evidence.
- Commit at the end of each step: `step-N: <summary>`.
- Keep the Commands section below up to date.

## Commands
Node 22.15.0 (`.nvmrc`); the host's default `node` is v12, so run `nvm use` first.
- Install: `npm ci`. Typecheck: `npm run typecheck`. All tests: `npm test` (needs Postgres:
  `docker compose up -d postgres`; each DB test file makes its own `nk_test_*` database, or set
  `TEST_DATABASE_URL`).
- One test file: `npx vitest run test/sim/warehouse.test.ts`; one test by name: `npx vitest run -t "429"`.
  Test log for evidence: `npx vitest run --reporter=verbose`. Step status and open issues: `docs/PROGRESS.md`.
- Stack (Postgres 18, warehouse simulator :8090, intake :8080, 2 relay workers, Prometheus :9090,
  Alertmanager :9093, Grafana :3000 (dashboard "Noordkade order intake"; admin/noordkade), alert
  sink): `docker compose up -d --build`; `docker compose ps` (9 containers healthy); stop
  `docker compose down` (`-v` also wipes Postgres, Prometheus data and the simulator journals).
  Intake runs migrations at start; by hand: `npm run migrate`. Local processes: `npm run intake`,
  `npm run worker`, `npm run alertsink`. Worker logs: `docker compose logs worker`. Logs carry
  real `time` and virtual `vtime`.
- Metrics: `curl localhost:8080/metrics` (intake, incl. DB gauges: oldest unconfirmed, open by state,
  invariant); workers on :8081/metrics inside Compose. Alerts: thresholds in `src/config` (`alerts`);
  after changing one run `npm run gen:alerts` (rewrites `ops/prometheus/*.yml`,
  `ops/alertmanager/alertmanager.yml`; a test fails if they are stale). Rule checks and promtool
  unit tests: `npm run test:alerts` (Docker). Page/warn notifications: `runs/<RUN_ID>/alerts.jsonl`
  (`RUN_ID` defaults to `dev`).
- Order status: `curl localhost:8080/orders/<orderNo>`; lists `curl 'localhost:8080/orders?retailer=R-0001'`;
  customer service `curl 'localhost:8080/cs/orders?state=HELD&source=rep'` (FAILED | HELD | DELAYED).
- Intake latency (p50/p95/p99): `npm run bench:intake -- --out <file>`; add
  `--warehouse-pressure http://localhost:8090` to run it during a simulator outage with 20 hanging calls.
- Scheduled run: set `RUN_SCHEDULE=certification RUN_REAL_START=<ISO, a few seconds ahead> RUN_ID=<id>`
  for `docker compose up` and the load generator alike, so all processes share one clock.
- Ops (runbook): `npm run ops -- delayed list`, `npm run ops -- delayed replay` (DELAYED due now),
  `npm run ops -- held list [source]`, `npm run ops -- held release|close <orderNo>`,
  `npm run ops -- lookup <orderNo>` (one warehouse lookup, diagnostics only). Same env as the stack
  (`RUN_SCHEDULE`, `RUN_REAL_START`) during a scheduled run.
- Full two-day replay without the outage (Step 3 done-check): `tools/run/replay.sh <share 0|1>`:
  empties the local order tables, restarts the stack on the `replay` schedule, runs the load
  generator and the customer-service actor (`npm run csactor`), reconciles and writes
  `docs/evidence/step-3-<date>-{reconcile,summary}-share<N>.json`; run files in `runs/<RUN_ID>/`.
  Summary alone: `npm run run:summary -- --run-id <id>`.
- Peak-hour detection run with the outage (Step 4 done-check, ~100 real min): `tools/run/peak.sh [share]`
  (schedule `peak`: 15:00–16:00 ×10, 16:00–17:30 real time, outage 16:40–17:00); writes
  `docs/evidence/step-4-<date>-{detection.json,detection.md,alerts.jsonl,reconcile-peak.json}`.
  Report alone (same `RUN_SCHEDULE`/`RUN_REAL_START` as the run): `npm run run:detection -- --run-id <id> --out <base>`.
  The load generator writes every user-visible problem to `runs/<id>/problems.jsonl`.
  Run scripts block idle suspend (`tools/run/awake.sh`), but closing the lid still suspends: a
  watchdog then aborts the run (exit 3, `runs/<id>/INVALID`). Keep the lid open and AC connected.
- Certification runs, both shares side by side (~100 real min; lid open, AC on, no other heavy work):
  `tools/run/cert-pair.sh` (share 0 on stack 1, share 1 on stack 2; evidence prefix
  `step-5-parallel`, set `EVIDENCE_PREFIX` to change it; `runs/cert-pair-<ts>/`). `NK_STACK=2` puts any
  run script on the second stack: Compose project `noordkade2`, ports 15432, 18080, 18090, 19090,
  19093, 13000. Remove it with `docker compose -p noordkade2 down -v`.
- One certification run (gate 1, ~100 real min; lid open, AC on):
  `tools/run/cert.sh 0` and `tools/run/cert.sh 1` (schedule `certification`, outage 16:40–17:00,
  customer-service actor, scripted on-call, a relay worker killed mid-call at 16:20); writes
  `docs/evidence/step-5-<date>-{reconcile,summary}-share<N>.json`, `detection-share<N>.{json,md}`,
  `{alerts,oncall}-share<N>.jsonl`, `worker-kill-share<N>.json`; exit = reconciler's.
  Postgres-restart run (scenario d, not a gate, ~50 min): `tools/run/dbrestart.sh` (`DOWN_S`, default 60).
- Runbook: `docs/RUNBOOK.md`. Scripted on-call (automated runs): `npm run oncall` (page → one lookup
  a minute → `delayed replay` → drain; `runs/<id>/oncall.jsonl`). Kill a worker mid-call:
  `npm run run:kill-worker -- --at <virtual ISO>`. Wait for a virtual time: `npm run -s run:at -- <ISO>`.
- Simulator outage start/stop: `curl -X POST localhost:8090/admin/outage/start` (`/stop`);
  dump: `curl localhost:8090/admin/dump`; warehouse lookup: `curl localhost:8090/orders/<orderNo>`.
- Load plan summary: `npm run loadgen -- --plan-only`. Run: `npm run loadgen` → `runs/<RUN_ID>/ledger.jsonl`.
  Slice: `-- --from <virtual ISO> --to <virtual ISO> --stop-at <virtual ISO>` (orders reaching intake
  in the window). A schedule can be inline JSON: `RUN_SCHEDULE='{"name":"x","segments":[{"from":"2026-12-31T15:58:00+01:00","speed":5}]}'`.
- Reconciler: `npm run reconcile -- --ledger runs/<id>/ledger.jsonl
  --db-url postgres://noordkade:noordkade@localhost:5432/noordkade --sim-url http://localhost:8090
  --out docs/evidence/<file>.json` (exit 0 OK, 1 NOT OK, 2 bad input). Self-test fixtures:
  `test/reconcile/fixtures/{planted,ok}` with `--db-file` / `--sim-file`. Without a relay (Step 2):
  `--intake-only` (no `--sim-*` needed).
- Timer lag per speed: `npm run clock:lag`.
- Cost (`docs/COST.md`): `npm run cost` rewrites its tables from the newest
  `docs/evidence/step-6-*-{measurements,prices}.json` (a test fails if they are stale; the prose around
  them is by hand). `npm run cost:prices` looks the prices up again. Measurement run, ~27 real min, empties
  stack 1's order tables: `tools/cost/measure.sh`. Sizes and assumptions: `CHOICES` in `tools/cost/model.ts`.
- Run `npm test` without a stack or other heavy work alongside: some tests run at ×100 and fail on delays.
- Still to come: Step 7 rehearsal.
