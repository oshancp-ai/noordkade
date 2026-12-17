# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Noordkade order intake service

Certification project (Gapstars AI Academy, Engineers track T3). Order intake for a Benelux
distributor that must survive quarter end without losing or duplicating orders.
Client brief: `docs/brief.pdf`. Requirements are final: no further questions to the client.

## Read before working
- `docs/PLAN.md`: steps in order, each with a done-check. Work on ONE step at a time.
- `docs/REQUIREMENTS.md`: brief, all client answers, assumptions A1–A13.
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
  count only from the real-time 16:00–17:00 hour.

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
- Order age is measured from our `accepted_at`, never the tablet's `client_created_at`.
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
(fill in as created: start stack, tests, certification run, reconciler, outage start/stop,
list/replay DELAYED, list/release/close HELD, lookup order)
