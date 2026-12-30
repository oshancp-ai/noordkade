# Requirements

Sources: Noordkade Distributie client brief v1.0 (21 Sep 2026, Engineers track T3) and the
Academy lead's answers in three rounds plus a cost answer. Round 3 (received 2026-12-15) is the
final round: no further questions can be asked. Everything still unknown is listed in §7 as an
assumption.

## 1. Business context and load (brief)
- 1,400 retail outlets across the Benelux. Orders come from field sales reps and from retailers.
- Last quarter: orders lost without anyone knowing, and ~30 duplicate deliveries.

| Measure | Value |
|---|---|
| Normal volume | ~2,200 orders/day, spread across the day |
| Quarter end | ~7,000 orders over two days, peaking at 900/hour |
| Warehouse | ~8 s per call, fails 1 call in 10 (outside our control) |
| Cost unit | 1,000 orders accepted |

Sponsor: "Measure the tail. The number we care about is orders sent minus orders recorded, and
it must be zero."

## 2. Definition of done and grading (brief)
1. Replayed quarter end with injected warehouse failures: zero lost orders, proven by reconciling
   every order by identifier (not totals).
2. Zero duplicate orders under retries, double submits and replayed messages, proven by test.
3. Injected failure detected from own instrumentation before any user-facing error, shown live.
4. Recovery to a correct state by a path executed during the demonstration.
5. ADR names the failure modes the architecture accepts.
6. Cost per 1,000 orders at normal and peak volume, every unit price with source and lookup date.

Must pass: (1) and (2). Scored: detection 20, live recovery 20, ADR 10, cost 10, elicitation 15,
defence of an unseen change 25. Pass = both gates + at least 70/100.
In scope: intake, idempotency and safe retries, detection, recovery, one reusable asset.
Out of scope: route planning, delivery scheduling, pricing and promotions, the real warehouse,
adoption of the asset by others.

## 3. Order sources
| Source | Idempotency key | Retry behaviour | Learns later status |
|---|---|---|---|
| Chain integration | PO number, unique per retailer (not across retailers) | One request per batch of ≤50 orders. No answer within 30 s, or an error response such as 503, → resends the SAME batch, up to 3 times, 2 min apart, same PO numbers, including orders already accepted. Stops ~7 min after the first attempt. Later: manual resend by chain staff, same PO numbers, any time | Only the per-order answer to each batch. Later changes reach a chain through customer service |
| Reps' tablet app | Order ID created on the tablet, kept on every resend | Waits 15 s, then retries every minute until it gets an answer, for up to 3 days (offline replays carry the rep's creation time). After 3 days it shows "not sent" and the rep re-enters it as a new order | Reads status from our endpoint when the rep looks at their orders; shows our text |
| Web portal (smaller retailers) | None. The form stays as it is for this assignment | No automatic retry; people click again when the page hangs | Reads status from our endpoint; shows our text |

No push notifications are required.

### Chain batches
- One request, up to 50 orders, each with its own PO number; one order can have up to ~500 lines.
- Each order is handled on its own; one invalid order must not hold back the valid ones.
- The answer states per PO number: accepted, or rejected and why.
- A rejected order is never resent as it was: it is corrected and sent with a new PO number.
- How we report a temporary failure on our side is our design decision.

### Identical contents
- Same retailer and same lines. A line = product code, quantity, unit price, promotion code.
  Line order does not matter. Orders carry no delivery address or delivery date.
- Identical contents can be two real orders (a top-up), but never within 10 minutes.

### Validation at intake
- The warehouse owns product codes, prices and promotions; intake cannot judge them. An order
  that fails only on those is accepted and, if the warehouse rejects it, becomes failed with the
  warehouse's reason.
- "Rejected and why" in a batch answer covers only what intake can judge. What intake checks is
  our decision. A legitimate 500-line order must never be rejected.

### Changes after acceptance
- An accepted order is final; a change is a new order. Cancellations are handled by customer
  service by phone with the warehouse, outside this system (out of scope).

## 4. Warehouse
| Behaviour | Detail |
|---|---|
| Order call | Send the Noordkade order number. New → recorded. Same number again → 409 Conflict = it already has the order; it remembers every number it recorded |
| Latency | ~8 s per call at peak, independent of our traffic. Use it as fixed behaviour in every test |
| Random failures | ~1 in 10 calls: a mix of timeouts and 503s (share not measured) |
| 503 | Returns quickly; the order has NOT been recorded |
| Timeout | Tells us nothing: the order may or may not have been recorded. Design and test for both. Share not measured |
| Rejection | 422 with a reason code and text. Typical: unknown or discontinued product code; unit price or promotion code not matching its price list; quantity not allowed for the product. About 1 order in 100 in the load test |
| Concurrency | Up to 20 concurrent calls from Noordkade. Above that: 429 Too Many Requests with Retry-After. No per-second limit |
| Lookup | By Noordkade order number; equally slow and unreliable at peak |
| Outage | Down once last quarter end for ~20 minutes in the busiest hour. During an outage calls hang until our own timeout, the lookup is down too, and nothing is recorded |

Our timeout, outage detection speed, relay pacing and backlog drain are our decisions; the ADR
must show the numbers.

## 5. Outcomes, statuses and people
- Accepted = saved with its outbox entry. Not fulfilled.
- Fulfilled (the confirmation) = the warehouse has recorded the order. Picking/delivery out of scope.
- Rejected by the warehouse = finished: failed with the warehouse's reason, on the customer
  service failed-orders list, nobody paged. A corrected order is a new order; the original stays
  failed for the record. A rejection at night waits until morning.
- Could not reach the warehouse = NOT finished: Noordkade still intends to deliver it;
  operations replays it once the warehouse is back, per our runbook. Whether it is marked failed
  is our design.
- To reps and retailers, "failed" means "will not arrive, enter it again". Some re-enter the same
  contents. A second delivery of the same order is NOT accepted, and naming it in the ADR does not
  cover it. Equally unacceptable: a real top-up that never goes through.
- Never just missing: the rep or retailer can always see where an order stands.
- Customer service works 08:00–18:00, works lists, is never paged. It can phone the rep or
  retailer and then release a held order or close it as a duplicate, the same working day. One
  held after 18:00 waits until 08:00, provided the rep or retailer can see it is on hold.
- Operations: one on-call engineer per week, 24/7; a second on standby in quarter-end week.

### Timing
- Reps and retailers expect the immediate answer ("accepted") within a couple of seconds, even at
  quarter end. That is not the confirmation.
- Retailers phone when an order has no fulfilled status 15 minutes after we accepted it. For a
  tablet replay the 15 minutes run from when it reaches us. "Before a customer notices" = within
  that window. Thresholds and what pages at night are our call, justified against it.
  Our reading (2026-12-18): an order HELD for customer service was visibly "on hold" until a person
  released it, so for a released order the window runs from its release.

## 6. Test, retention and cost requirements
### Replay
- 16:00–17:00 on the last day runs in real time, with ~1/3 of the 900 orders in the last
  15 minutes, the chain batches of up to 50, and a 20-minute warehouse outage inside that hour.
- Quieter parts may be compressed, but the full ~7,000 orders are sent with the given failures
  (8 s, 1 in 10, ~1 in 100 rejected), and the run ends with reconciliation of every order by
  identifier.
- Compression must not change what the system sees: time rules (10-minute rule, client retry
  intervals, tablet replays up to 3 days later) behave as on the real days.
- Record what was compressed and how; report peak-hour results from the real-time hour.
  Our schedule extends real speed to 17:15 (17:30 until 2026-12-28), so the warehouse's return at 17:00 (A1), the
  operations replay, the drain and re-entries just after the replay also run in real time.
- The failure test must include: portal orders with no key; a rep or retailer re-entering an
  order that could not reach the warehouse, around the time operations replays it.

### Retention
- Order records: kept 7 years (finance). Last 13 months online and searchable; older may move to
  cheaper archive storage. Both are in the operating cost.
- Idempotency keys: at least as long as a duplicate can still arrive; justify the number.
- Logs and metrics: no company rule; we choose, justify and include in the cost.

### Cost
- Not tied to a provider; order data must stay in the EU. AWS Frankfurt (eu-central-1) is used.
  Name the region and keep the source and lookup date for every price.
- Cost per 1,000 orders = hosting cost only. People time is not included; report incident hours
  separately.
- Brief line items: compute (sized for 900/hour), queue or broker (messages per order incl.
  retries), database (orders and idempotency keys retained), observability (logs, metrics and
  traces per order).

## 7. Assumptions (no further questions possible)
| # | Assumption | Why it is reasonable | Where it bites |
|---|---|---|---|
| A1 | The 20-minute outage runs 16:40–17:00, over the final burst | Worst case inside the stated hour | Load test, backlog numbers |
| A2 | Half of the random failures are timeouts, half 503s | Client has not measured; setting | Throughput, simulator |
| A3 | Share of timeouts that recorded the order: certification runs at both 0 and 1 | Client: design and test for both | Simulator, evidence |
| A4 | Lookups count towards the 20 concurrent calls | Conservative | Concurrency budget |
| A5 | A call we abandon at our timeout no longer counts towards the 20 | Unknown; 429 handling covers it if wrong | Worker |
| A6 | The reps' app treats an error response like no answer and retries every minute | Matches "retries until it gets an answer"; unconfirmed | Intake error handling |
| A7 | A retailer ID identifies the ordering outlet; a chain batch never holds two identical orders for the same retailer ID | Implied by "identical within 10 minutes is never two real orders" | Hold rule (we hold, never merge, keyed orders, so a wrong assumption costs a phone call, not an order) |
| A8 | Portal re-clicks happen while the page hangs, within 10 minutes of the first click | Client: "click again when the page hangs" | Load generator |
| A9 | Chain staff manual resends after the integration gives up arrive within the run (e.g. next morning) | Timing unknown; keys cover any time within 13 months | Load generator |
| A10 | The ~7,000 orders are counted by creation time in the two days; some tablet replays arrive after | Tablet replays up to 3 days later | Run length |
| A11 | Simulated timeline has no weekend; customer service hours apply every simulated day | Not specified | Customer-service actor |
| A12 | Authentication of reps and retailers is outside this assignment | Not mentioned in the brief | API |
| A13 | Rest of day 1 and day 2 order distribution is a recorded, configurable profile | Only the peak hour was specified | Load generator |
| A14 | Source mix and population: reps 50%, chains 30%, portal 20% of orders; 1,400 retailers, of which ~300 outlets belong to 8 chains; 60 reps. Client behaviour rates (re-entries, top-ups, structurally invalid orders, dropped responses, offline replays) are load-generator settings recorded with each run | Not specified; all configurable in `src/config` | Load generator |
| A15 | An order has about 45 lines on average: chains about 100, reps about 20, portal about 13. It is a load-generator setting | The client gave a maximum of ~500 and no average | Database size and its cost (`COST.md` shows twice as many, and 500 for every order) |

## 8. Elicitation log
Record the actual send and answer dates when submitting.

| Round | Questions | Main design effect |
|---|---|---|
| 1 | Keys per source; warehouse API; meaning of fulfilled; client retry behaviour; peak shape; offline submissions; alerting; visible failures | Per-source keys, async acceptance, 409 = fulfilled, 15-minute window, load shape |
| — | Cloud provider for pricing | AWS eu-central-1, EU data residency |
| 2 | Batch format; "failed" when unreachable; identical contents; compressed replay | Per-order batch handling; DELAYED and HELD states; content hash; virtual clock |
| 3 (final, 2026-12-15) | Chain errors; held duplicates; portal token; status delivery; confirmation; warehouse failure shape; rejections; capacity; intake validation; changes after acceptance; retention and cost | 503 for partial batches; status endpoint; 422 → failed; 20-call budget; timeout handling for both cases; key and data retention; hosting-only cost |
