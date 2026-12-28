# ADR 0001 — Order intake architecture

Status: Draft — requirements final; numbers marked "estimate" are replaced with measured values in Step 6
Last updated: 2026-12-28

## Context
Quarter end triples volume (~7,000 orders in two days, 900 in the busiest hour, ~300 of them in
its last 15 minutes, chain batches of up to 50 orders of up to ~500 lines). The warehouse takes
~8 s per call regardless of our traffic, fails ~1 call in 10 (quick 503s that never record, and
timeouts that may or may not have recorded), rejects ~1 order in 100 with 422, allows 20
concurrent calls, and was down ~20 minutes in the busiest hour last quarter (calls hang, nothing
recorded). Today orders are lost silently and ~30 duplicate deliveries happen per quarter, partly
because reps and retailers re-enter orders they see as "failed".
Throughput is modest; the hard problems are unknown outcomes and people re-entering orders.

## Decisions
1. **Asynchronous acceptance.** Intake commits order + outbox entry and returns 202 with the
   Noordkade order number within ~2 s. The confirmation (fulfilled) follows; apps and portal read
   it from our status endpoint. Reason: the warehouse alone takes 8 s.
2. **Postgres as store and queue** (`FOR UPDATE SKIP LOCKED`, leases). One durable system and a
   transactional outbox without a broker. The brief's queue line item becomes outbox rows and
   warehouse calls per order, priced under the database and compute.
3. **Per-source idempotency.** Chain (retailer, PO) kept while the order is online (13 months),
   because chain staff can resend manually at any time and PO numbers are unique per retailer.
   Rep (rep, tablet order ID) kept 96 h: tablet replays stop after 3 days, plus 1 day margin;
   longer would risk matching a reused tablet ID to an old order. Portal has no key: identical
   order within 10 minutes = the same order (the client says two real orders are never that close),
   whichever source placed the earlier one; only portal orders are merged, keyed orders are held.
4. **Chain batches per order; 503 for temporary failures.** Each order has its own transaction and
   result; stored outcomes are returned on resends. If any order hits a temporary failure, the
   batch is answered 503 after committing the rest; the chain resends the same batch. A temporary
   failure is never answered as "rejected", because a rejected order is corrected and re-entered
   with a new PO number.
5. **Intake validates only structure.** Product codes, prices and promotions belong to the
   warehouse; its 422 makes the order FAILED with the warehouse's reason. Generous size limits
   (2× the stated maxima) protect the service without rejecting legitimate orders.
6. **At-least-once warehouse calls, deduplicated by the warehouse.** Same order number on every
   attempt. 2xx or 409 = fulfilled; 422 = failed, never retried; 503 and timeouts retried with
   backoff and jitter; 429 waits for Retry-After. Correct whether a timed-out call recorded the
   order or not, which is why both extremes are tested.
7. **Lookup not used in the processing path.** Same latency and failure profile as the order call
   and down during outages; it would spend the 20-call budget without settling anything a retry
   plus 409 does not. Used by the runbook for diagnostics, one call at a time.
8. **Concurrency budget 16 of 20.** 2 relay replicas × 8 calls; 4 left for diagnostics. Static
   limits rather than a distributed semaphore: simpler, and 429 handling covers mistakes.
9. **Unreachable ≠ failed.** An order unfulfilled 10 minutes after acceptance is shown DELAYED
   ("we will still deliver it, do not enter it again") and keeps being retried; it resumes by
   itself when the warehouse answers, and operations can force a replay. FAILED is reserved for
   warehouse rejections. Reason: "failed" makes people re-enter; Noordkade still intends to
   deliver. Automatic resume is safe because the warehouse slowdown does not depend on our
   traffic and the budget stays under 20; it also avoids waiting for an engineer at night.
10. **Hold identical re-entries for a person to decide.** A new order with the same retailer and
    lines is HELD (visible, not sent) when the earlier identical order is unfulfilled, was
    accepted within 10 minutes under a different key, or was DELAYED and fulfilled within the
    last 96 h. Customer service phones the rep or retailer the same working day and releases it
    or closes it as a duplicate. Checks run under an advisory lock on (retailer, content hash), so
    a re-entry racing the replay is held whichever happens first.
    Lookback 96 h: a rep who saw "delayed" may re-enter on an offline tablet, and that order can
    arrive up to 3 days later; plus 1 day margin. A false hold delays a genuine top-up by at most
    one customer-service working day; a missed re-entry is a second delivery.
    Rejected alternatives: merging (a genuine top-up never goes through), rejecting (reads as
    failed and invites another re-entry), hold without a lookback (misses late tablet re-entries).
11. **Thresholds from the 15-minute window** (from our acceptance; for tablet replays, from when
    they reach us; for a released HELD order, from its release, since it was visibly on hold). Page when the circuit is open > 1 min or the oldest unconfirmed order is
    > 5 min old; DELAYED status at 10 min; customers would phone at 15. Normal peak behaviour
    (8 s calls, 10% failures, retries) confirms orders in well under 5 min, so these do not fire
    on an ordinary quarter end.
12. **Timeout 20 s.** Above the 8 s peak so slowness is not treated as failure; short enough that
    hanging calls during an outage free their slots quickly.
13. **Shared virtual clock** for compressed replays: all components take time from one schedule,
    so time rules behave as on real days. 16:00–17:15 on day 2 runs at real speed: the stated
    hour plus the outage's end at 17:00, the replay, the drain and the re-entries around it.
14. **Retention.** Orders 13 months online, then archive up to 7 years (finance). Logs 30 days:
    incidents and customer queries are investigated within days, and the order history itself
    lives in the database. Metrics 400 days: compare each quarter end with the same quarter last
    year; metrics carry no order IDs, so this stays cheap. All data in eu-central-1 (EU residency).

## Relay numbers (decided in Step 3)
- Call timeout 20 s; lease 60 s (call + writes with 3× margin, so a slow write never causes a
  double claim; a dead worker's order resumes within 1 min, inside the 10-min DELAYED threshold).
- Retry after 503 or timeout: full jitter in [1 s, min(60 s, 5 s × 2^(n−1))]. Three failures in a
  row (p ≈ 0.001) settle in ~2.5 min, under the 5-min page. DELAYED orders: every 60 s while the
  circuit is closed.
- Circuit per replica: opens at ≥ 50% failures over the last 20 calls (min 10) or 5 consecutive
  timeouts. At the normal 10% (half timeouts) these happen with probability ≈ 7×10⁻⁶ per window
  and ≈ 3×10⁻⁷ per sequence; in an outage the first wave of hung calls opens it ~20 s in. Open
  30 s, then one probe at a time; a successful probe closes it and makes DELAYED orders due now.
  429 is not counted: the slot waits Retry-After and a warning is logged.
- Oldest first (accepted or released time). Finished outbox rows are kept (calls per order are
  measured from them).

## Detection (decided in Step 4)
- **Own instrumentation only.** `prom-client` metrics from intake and each relay replica,
  scraped every 5 s by Prometheus; Alertmanager routes PAGE and WARN to a webhook. The warehouse
  simulator is never scraped: the page must come from what we would have in production.
- **Labels are bounded** (route template, source, outcome, answer class, state, kind). Never order
  numbers, keys or client refs: series do not grow with orders (tested), so 400 days of metrics stay cheap.
- **What pages, 24/7:** circuit open or half-open in a replica for 1 min (a failing probe flips
  open → half-open → open, so "not closed" is the signal); oldest open non-HELD order > 5 min
  (virtual age from `coalesce(released_at, accepted_at)`); any DELAYED order; intake 5xx or
  p99 > 2 s for 2 min; intake unreachable for 1 min; any invariant violation (an open order with
  no open outbox row, a HELD order with one, a finished order with one).
  Why these numbers: customers phone at 15 min; DELAYED shows at 10; a normal quarter end confirms
  orders in under 2 min (Step 3: max 82 s), so 5 min never fires on normal traffic; an outage
  opens the circuit about 20 s in (5 consecutive 20 s timeouts), so the circuit page arrives about
  1.5 min after the warehouse stops answering, long before anyone can see DELAYED.
- **What warns (dashboard, never pages):** warehouse failures > 20% over 5 min (normal 10%) while
  the circuit stayed closed; any 429 (our budget is wrong); repeats of known keys > 15% of keyed
  submissions over 15 min (Step 3: 2.9% normal, ≤ 8.5% in any hour), meaning answers may not
  reach clients; 5+ HELD in 15 min; a relay replica down; DB gauges unreadable.
  FAILED and HELD never page: customer service works those lists.
- **Units.** Intake latency in real seconds (our processing; the 2 s page applies to it).
  Warehouse call duration and every order age in virtual seconds. Alert windows are real time,
  so detection is judged only in the real-time window (accepted failure mode, test-only).
- **DB gauges** (oldest, open by state, invariant) are one SQL statement per scrape of intake's
  `/metrics` (one snapshot; intake and relay write order and outbox in one transaction, so a
  correct database never shows a transient violation: tested). Only open orders are scanned
  (partial index `orders_open`).
- **Thresholds live in `src/config`;** `npm run gen:alerts` renders the Prometheus rules and the
  Prometheus and Alertmanager configs; a test fails if the committed files differ; promtool unit
  tests check each rule against synthetic series.

## Recovery (decided in Step 5)
- **The runbook (`docs/RUNBOOK.md`) is the recovery path.** During a warehouse outage nothing is
  needed for correctness: confirm with one lookup at a time, at most once a minute (the
  diagnostics share of the 20 calls), then force-replay DELAYED once the lookup answers, watch the
  drain, verify. Automated runs use a scripted on-call actor that follows the same steps
  (`tools/oncall`); the live demo uses a person and `npm run ops`.
- **A worker crash needs no action:** its leases expire after 60 s and the orders are claimed
  again with the same number. Each process start has its own lease-owner id (a restarted
  container keeps its hostname and PID 1), so a restarted worker never shares a lease owner with
  the process that died.
- **A lost LISTEN connection (Postgres restart) is re-established** on the next idle-poll
  interval; meanwhile slots poll, so no order waits on it.

## Capacity and backlog numbers (estimates, with the Step 5 measurements)
- Average warehouse slot time per attempt ≈ 0.9 × 8 s + 0.05 × 20 s (timeout) + 0.05 × ~0 s
  (503) ≈ 8.2 s, assuming half the failures are timeouts (A2).
- Busiest 15 minutes: 20 orders/min ≈ 0.33/s × ~1.1 attempts per order × 8.2 s ≈ 3 calls in
  flight. Budget 16 → ≈ 16 / 8.2 × 0.9 ≈ 1.75 orders/s ≈ 105 orders/min, about 5× the burst.
- 20-minute outage at 16:40–17:00 (A1): ~67 orders (16:40–16:45) + ~300 (final 15 min) ≈ 370
  queued; ~170 of them show DELAYED before 17:00. Drain at ~105/min ≈ 3.5 min after the
  warehouse answers.
- Orders accepted in roughly the first 6 minutes of the outage (~80–90) cannot be confirmed within
  15 minutes under any design. They see DELAYED at 10 minutes; on-call is paged within minutes of
  the outage starting.
- **Measured in the two certification runs** (recorded share 0 / 1, both reconciled OK;
  `docs/evidence/step-5-2026-12-28-certification.md`):
  - Largest backlog: 366 / 366 orders (estimate ≈ 370).
  - DELAYED: 121 / 121 orders, at most 106 open at once (estimate ~170).
  - Drain from the replay to no DELAYED left: 292 s / 352 s (estimate ≈ 3.5 min). In the share 1
    run all but one were done within 3 min.
  - Orders users saw unfulfilled after 15 minutes: 71 / 69 (estimate ~80–90).
  - First page: 122.6 s / 119.4 s after the outage started, 474.8 s / 477.5 s before the first
    problem a user could see.
  - Intake p99 during the outage: 25 ms for `/orders`, 483 ms for `/chain-batches`, no 5xx.

## Assumptions
See `REQUIREMENTS.md` §7 (A1–A13). Most relevant here: outage placement (A1), timeout/503 split
(A2), lookups count toward the 20 (A4), reps' app retries after an error response (A6), a
retailer ID identifies one outlet (A7).

## Failure modes we deliberately accept
- **Portal re-click more than 10 minutes after the first submit, after the original was already
  fulfilled without delay:** indistinguishable from a legitimate top-up, so it is delivered twice.
  Narrowed by: answers within ~2 s (pages should not hang), status visible in the portal, and the
  hold rule while the original is unfulfilled. Proposed improvement: a hidden submission token in
  the portal form would close it (the form is out of scope for this assignment).
- **Rep re-entry after the app's 3-day give-up when the original was accepted but every response
  was lost for 3 days:** treated as a new order. Requires our answers to be lost for three days;
  the "repeat submissions of known keys" warning would show it long before.
- **Re-entry with changed contents** is a new order (the client's rule: a change is a new order).
  Only identical re-entries are held; the DELAYED wording asks people not to re-enter.
- **Genuine top-ups held** after a delayed original, or within 10 minutes under a new key: delayed
  until customer service confirms (overnight if after 18:00). Delay, never loss.
- **Outage longer than the chain's resend window (~7 min) for intake itself** (our database down):
  chain orders are not accepted until chain staff resend manually; they received no success, so
  nothing is silently lost. Reps retry for 3 days; portal users click again.
- **Single Postgres instance** is a single point of failure for intake.
- **Orders accepted early in a long warehouse outage** miss the 15-minute window (see numbers).
- **No ordering guarantee** between orders.
- **Test-only:** in compressed segments real processing time is stretched by the factor, and alert
  windows run in real time, so detection and peak results are taken from the real-time window
  (day 2, 16:00–17:15; the Step 5 gate runs used 16:00–17:30). At ×120 a large chain
  batch can reach the 20 s batch deadline and get a 503, and clients may time out, only because of the
  compression; they resend.

## Consequences
- Intake latency is independent of the warehouse.
- Every order carries a client ref (the load generator's logical order ID in tests), stored and
  logged for reconciliation by identifier, including portal orders, which have no key. It is never
  used in any decision.
- Correctness rests on the warehouse answering 409 for known order numbers (confirmed by client).
- The outbox is the relay's work queue (attempts, next attempt, lease). A HELD order has no outbox
  row, so the relay cannot send it; releasing it adds the row in the same transaction.
- Customer service decides HELD orders (release → sent, clock restarts; close → CLOSED_DUPLICATE);
  in automated runs a scripted actor stands in for the phone call, deciding from the ledger.
- Customer service gains a HELD list beside FAILED and a read-only DELAYED list; operations owns
  the outage runbook.
- Cost is hosting only: compute sized for the peak, Postgres including 13 months of orders and
  keys, archive storage, 30 days of logs and 400 days of metrics, all in eu-central-1. Incident
  hours are reported separately.
