# Runbook: Noordkade order intake

For the on-call engineer (operations) and customer service. Each scenario tells you what you see,
what to run, and how you know it is done.
Another team can start from [RUNBOOK-TEMPLATE.md](RUNBOOK-TEMPLATE.md); this is its worked example.

**Rules that hold in every scenario:**
- An accepted order is never lost. It is committed together with its outbox row, and the relay
  keeps trying until the warehouse answers.
- An order is never delivered twice. Every attempt sends the same Noordkade order number, and the
  warehouse answers 409 for a number it already has.

So your job in an incident is mainly to **confirm, communicate and verify**, not to rescue orders.

The commands below are run from the repository root with Node 22 (`nvm use`). During a scripted
run, set the same `RUN_SCHEDULE` and `RUN_REAL_START` as the stack, so the tools share its clock.

| Command | What it does |
|---|---|
| `npm run ops -- delayed list` | DELAYED orders, oldest first: age, attempts, last outcome, next attempt |
| `npm run ops -- delayed replay` | Make every DELAYED order due now. The relay sends them within its budget of 16 calls |
| `npm run ops -- lookup <orderNo>` | ONE warehouse lookup, for diagnostics only. It uses one of the 4 calls kept free for diagnostics. Never run lookups in a loop or in parallel |
| `npm run ops -- held list [rep\|portal\|chain]` | The HELD list: possible repeats waiting for customer service |
| `npm run ops -- held release <orderNo>` / `held close <orderNo>` | Customer service: send it after all, or close it as a repeat |
| `curl 'localhost:8080/cs/orders?state=FAILED'` | Orders the warehouse rejected (422), with its reason |
| `curl localhost:8080/orders/<orderNo>` | What the rep or retailer sees for one order |
| `npm run reconcile -- --ledger … --db-url … --sim-url …` | Test runs only: check every order by identifier (exit 0 = OK) |

**Where to look:**
- the Grafana dashboard "Noordkade order intake" (`localhost:3000`);
- the alerts, in Alertmanager (`localhost:9093`);
- the logs (`docker compose logs intake|worker`). Each line carries the real `time`, the virtual
  `vtime` and the `orderNo`.

---

## 1. Warehouse outage (the main incident)

**What you see:**
1. **PAGE `CircuitNotClosed`**, about 1–2 min after the warehouse stops answering. A relay
   replica's circuit breaker is open or half-open. On the dashboard, "Circuit breaker per
   replica" shows open, and "Warehouse answers by class" shows timeouts with no 2xx.
2. **PAGE `OldestUnconfirmedOrder`**, once the oldest open order is older than 5 min. See the
   panel "Oldest unconfirmed order".
3. **PAGE `OrdersDelayed`**, 10 min after the first unanswered order. Reps and retailers now see
   *"Delayed: the warehouse is not reachable. We will still deliver this order. Do not enter it
   again."*

**What to do:**
1. **Confirm.** Look up the oldest open order:
   - find it with `ops delayed list`, or take any order from the "Oldest unconfirmed order" panel;
   - run `ops lookup <orderNo>`;
   - while the warehouse is down, the lookup hangs until our 20 s timeout (`timeout`) or fails;
   - repeat **at most once a minute, one at a time**.
2. **During the outage, nothing is needed for correctness.**
   - Intake keeps accepting orders in about a second; it never calls the warehouse.
   - Orders wait in the outbox. They are shown DELAYED from 10 min, and the relay keeps probing.
   - Do NOT restart workers, and do NOT mark orders failed. FAILED is only for warehouse
     rejections, and it makes people re-enter their orders.
   - Tell the warehouse team, and customer service: "orders are delayed, not lost; re-entries
     will be held".
3. **When the lookup answers** (200 = it has the order, 404 = it does not know it), the warehouse
   is back:
   - run `ops delayed replay`, once. The relay resumes by itself when its circuit closes; the
     replay makes sure every DELAYED order is due now instead of at its next slow retry;
   - the relay sends at most 16 at a time, so the warehouse limit of 20 is never reached;
   - every order keeps its number, so an order the warehouse already recorded just answers 409
     and is marked FULFILLED.
4. **Watch the drain:**
   - on the dashboard, "Open orders" and "Oldest unconfirmed order" fall, "Warehouse calls in
     flight vs budget" sits at 16 or less, and "429 answers" stays at 0;
   - `ops delayed list` shrinks to 0;
   - the pages resolve by themselves: circuit, then DELAYED, then oldest.
5. **Hand over to customer service** (section 2):
   - re-entries made while the order was DELAYED are now HELD (alert `HeldRising` may warn);
   - FAILED orders, rejected by the warehouse, are on the FAILED list.
6. **Verify:**
   - in production: "Invariant: orders in no valid state" = 0, and no open order older than a few
     minutes;
   - in a test run: run the reconciler, which must exit 0.

**Done when:** no DELAYED order is open, every page is resolved, and the invariant is 0.

## 2. HELD and FAILED orders (customer service, 08:00–18:00, never paged)
**HELD** means *"On hold: this may repeat order N. Customer service will contact you."* The order
has the same retailer and the same lines as order N, and one of these is true:
- order N was accepted within the last 10 minutes under a different key;
- order N is not yet fulfilled;
- order N was DELAYED and was fulfilled within the last 96 h.

**What to do:** phone the rep or retailer. Then either:
- `ops held close <orderNo>`: it is a repeat. The order becomes CLOSED_DUPLICATE, *"Closed as a
  repeat of order N, which is being delivered"*. Order N is not affected;
- `ops held release <orderNo>`: it is a genuine top-up. The order is sent now, and its 15-minute
  clock starts at the release.

Decide the same working day. An order held after 18:00 waits until 08:00; the rep or retailer can
see that it is on hold. **Never close a genuine top-up:** if in doubt, release it.

**FAILED** means the warehouse rejected the order (422: product code, price, promotion or
quantity). It is finished and is never retried. The rep or retailer sees the warehouse's reason.
Help them enter a corrected order, which is a new order. The original stays FAILED for the record.

## 3. A relay worker crashed or was killed
**What you see:**
- WARN `RelayReplicaDown`;
- "Circuit breaker per replica" and "Warehouse calls in flight" lose one replica.

**What happens by itself:**
- the orders the dead worker was sending keep their lease for 60 s, then the other replica
  claims them again;
- they go out with the same order number. If the dead worker's call had reached the warehouse,
  the retry answers 409 and the order is FULFILLED once.

**What to do:**
- start the worker again: `docker compose up -d worker`;
- check that "Warehouse calls in flight" returns to two replicas;
- no order needs a manual action.

**Done when** `RelayReplicaDown` is resolved and "Oldest unconfirmed order" is normal again
(under about 2 min).

## 4. Intake or Postgres restarted
**What you see:**
- PAGE `IntakeDown`, or PAGE `IntakeErrors` (5xx for 2 min);
- the dashboard panel "Intake requests by code" shows 503 or no traffic;
- WARN `DbGaugesUnavailable` while Postgres is down.

**What happens by itself:**
- a request that could not commit gets 503 (a chain batch: 503 for the whole batch, with the
  orders that did commit kept), and nothing half-written is stored;
- the clients resend:
  - the rep app every minute, with the same tablet order ID;
  - the chain integration with the same batch and the same PO numbers, 3 times over about
    7 min;
  - a portal user clicks again, and a click within 10 min joins the first order;
- the stored keys make every resend return the original answer.

**What to do:**
1. Bring the service back: `docker compose up -d postgres intake`.
2. Check `curl localhost:8080/health`.
3. Check that "Intake requests by code" shows 2xx again. The relay reconnects by itself, and
   idle slots fall back to polling until LISTEN is back.
4. If the outage lasted longer than the chain's resend window (about 7 min), tell the chain
   integration team to resend the batches of that window manually, with the same PO numbers. That
   is safe, because the stored keys return the original answers.

**Done when** both pages are resolved, "Intake p99 by route" is under 2 s, and the invariant is 0.

## 5. Warnings (dashboard and alert sink only; never paged)
| Warning | Meaning | What to do |
|---|---|---|
| `WarehouseFailuresAboveNormal` | Over 20% of warehouse calls fail (normally 10%), but the circuit is still closed | Watch it. If it rises, the circuit will open and page. Tell the warehouse team |
| `WarehouseTooManyRequests` | The warehouse answered 429: we exceeded its 20 concurrent calls. Our budget is wrong, or someone runs lookups in a loop | Stop any extra lookups. Check `WORKER_REPLICAS` × `WORKER_CONCURRENCY` ≤ 16. The relay waits for `Retry-After` by itself |
| `KnownKeyRepeatsHigh` | Many submissions repeat keys we already know: our answers may not be reaching clients | Check intake latency and errors, and the network path to the clients |
| `HeldRising` | 5 or more orders HELD in 15 min (usually after an outage) | Tell customer service; plan people for the HELD list |
| `RelayReplicaDown` | A relay replica is not scraped | Section 3 |
| `DbGaugesUnavailable` | Intake cannot read the database gauges, so the oldest-order and DELAYED pages are blind | Check Postgres. Section 4 |

## 6. Paging policy (why these pages)
- **Customers phone 15 minutes after acceptance.** Orders are shown DELAYED at 10 minutes, and
  the oldest-order page fires at 5. A normal quarter end confirms orders in under 2 minutes, so
  these pages mean a real problem.
- **The circuit page detects a warehouse outage within about 2 minutes,** long before anyone
  can see DELAYED.
- **FAILED and HELD never page:** customer service works those lists during office hours.
