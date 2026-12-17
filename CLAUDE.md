# Noordkade order intake service

Certification project (Gapstars AI Academy, Engineers track T3). Order intake for a Benelux
distributor that must survive quarter end without losing or duplicating orders.
Client brief: `docs/brief.pdf`. Requirements are final: no further questions to the client.

## Read before working
- `docs/PLAN.md`: steps in order, each with a done-check. Work on ONE step at a time.
- `docs/REQUIREMENTS.md`: brief, all client answers, assumptions A1–A13.
- `docs/adr/0001-order-intake-architecture.md`: decisions, numbers, accepted failure modes.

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
  retry with same order number; 429 → wait Retry-After. Lookup is diagnostics only.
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
