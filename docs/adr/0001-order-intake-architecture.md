# ADR 0001 — Order intake architecture

Status: Accepted (2026-12-30). Numbers are measured, or labelled as calculated
Last updated: 2026-12-30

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
15. **On AWS, the database runs in two zones** (RDS Multi-AZ; agreed 2026-12-30). Every commit is also on
    the standby, so losing a zone or its disk loses no accepted order. With one zone we would restore
    a backup, which can miss the last minutes of accepted orders, against "zero lost orders". It
    doubles the database price (`docs/COST.md` shows both). The local stack has one Postgres.
16. **AWS services:** Fargate for intake and the relay, RDS for PostgreSQL, S3 Glacier Deep Archive, the
    managed services for Prometheus and Grafana, CloudWatch Logs. Reasons and prices are in
    `docs/COST.md`. Nothing has been deployed there; every measurement is from local Docker. One thing
    to set on day one: a new managed Prometheus workspace evaluates rules
    [60 s late by default](https://docs.aws.amazon.com/prometheus/latest/userguide/AMP-workspace-configuration.html),
    which would delay every page by a minute.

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

## Capacity and backlog numbers
**Calculated** (assumes half the failures are timeouts, A2):
- Average time a call slot is busy per attempt: 0.9 × 8 s + 0.05 × 20 s (timeout) + 0.05 × ~0 s (503)
  ≈ 8.2 s.
- Busiest 15 minutes: 20 orders/min × ~1.1 attempts × 8.2 s ≈ 3 calls in flight.
- Capacity: 16 slots ÷ 8.2 s × 0.9 ≈ 1.75 orders/s ≈ 105 orders/min, about 5× that burst.
- Orders accepted in roughly the first 6 minutes of a 20-minute outage can't be confirmed within
  15 minutes under any design. They see DELAYED at 10 minutes, and on-call is paged before that.

**Measured** in four certification runs: the two gate runs, one at a time (Step 5), and the pair of
28 December side by side. Recorded share 0 / 1 each. All reconciled OK; share 0 of the pair only after a
reconciler rule was corrected (`docs/evidence/step-5-parallel-2026-12-28-comparison.md`).

| | Gate runs | Pair |
|---|---|---|
| Largest backlog (orders) | 366 / 366 | 366 / 366 |
| Ever DELAYED; most open at once | 121 / 121; 106 / 106 | 121 / 121; 106 / 106 |
| Replay → on-call sees no DELAYED (looks once a minute) | 292 / 352 s | 232 / 172 s |
| First page after the outage starts | 122.6 / 119.4 s | 117.7 / 127.6 s |
| Page before the first problem a user could see | 474.8 / 477.5 s | 479.5 / 469.1 s |
| Intake p99 in the outage: `/orders` | 25 / 25 ms | 25 / 24 ms |
| Intake p99 in the outage: `/chain-batches` | 483 / 483 ms | 965 / 483 ms |
| Intake 5xx in the outage | 0 / 0 | 0 / 0 |
| Warehouse calls per order sent | 1.125 / 1.125 | 1.125 / 1.125 |

- Orders that users saw unfulfilled after 15 minutes: 71 / 69 in the gate runs.
- A 60 s Postgres stop: 11 orders got a 503, and all were accepted later (separate run).

## Assumptions
All of them; the reasons are in `REQUIREMENTS.md` §7.

| # | We assume | If it is wrong |
|---|---|---|
| A1 | The 20-minute outage runs 16:40–17:00, over the final burst | An outage at another time gives a smaller backlog; a longer one, more DELAYED |
| A2 | Half of the random failures are timeouts, half 503s | More timeouts keep slots busy for longer: lower capacity (16 slots leave about 5×) |
| A3 | Timed-out calls may or may not have recorded the order: tested at 0% and 100% | Nothing: both extremes reconciled |
| A4 | Lookups count towards the 20 concurrent calls | Nothing: we would have 4 more calls |
| A5 | A call we gave up on no longer counts towards the 20 | 429s: the relay waits and warns |
| A6 | The reps' app treats an error like no answer and retries every minute | Orders wait on the tablet until the rep resends |
| A7 | A retailer ID is one outlet; a batch never has two identical orders for it | A genuine order is HELD and costs a phone call, not an order |
| A8 | Portal re-clicks come while the page hangs, within 10 minutes | A later click can be delivered twice (accepted failure mode below) |
| A9 | Chain staff resend by hand within the run (e.g. the next morning) | Nothing within 13 months: the keys are kept |
| A10 | The ~7,000 orders are counted by creation time; some tablet replays arrive later | Only the length of the test runs |
| A11 | No weekends; customer service works every simulated day | HELD orders wait over a weekend; cost per order shifts slightly |
| A12 | Logging in is outside this assignment | The API needs it before real use |
| A13 | The spread of orders outside the peak hour is our own profile | Compressed hours look different; the peak hour is as the client stated |
| A14 | Source mix, population and client behaviour rates are load-generator settings | More or fewer HELD orders and repeats |
| A15 | About 45 lines per order on average | Storage and its cost; see `COST.md` |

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
- **One database for everything.** Intake stops while Postgres is away. On AWS a failover
  [typically takes 60–120 s](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZ.Failover.html);
  clients get a 503 and resend. Accepted orders are safe.
- **A short database stop sends no page.** `IntakeErrors` needs 120 s of 5xx answers. In the 60 s test
  nobody was paged, and every order was accepted later.
- **One intake process.** While it restarts, clients get no answer and resend: reps for 3 days, chains for
  about 7 min, portal users by clicking again. `COST.md` shows the price of a second one.
- **Each relay replica learns on its own that the warehouse is down.** The circuit state is in memory, so
  after a restart a replica makes a few calls that time out before it stops. It costs time, not orders.
- **Racing identical requests can get `accepted_at` in the wrong order,** by milliseconds: the time is read
  before the lock. The hold and merge decisions are still right (tested).
- **Orders are not archived yet.** The job that moves them out after 13 months is outside this
  assignment. Until it exists they stay in the database, which has room.
- **Some warnings have only been seen in tests:** 429 and "failures above normal" never fired in a full run,
  because neither situation occurred. No page depends on them.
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
