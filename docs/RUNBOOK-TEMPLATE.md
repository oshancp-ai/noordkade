# Runbook template: a downstream you can't rely on

**For any service that accepts work, promises to finish it, and passes it to another system that can be
slow, fail or go down.** Examples: orders to a warehouse, payments to a bank, shipments to a carrier.

Copy this file, replace every `<placeholder>`, and delete this section and the notes marked *Adopting*.
[RUNBOOK.md](RUNBOOK.md) is the same runbook filled in for the Noordkade order intake.

## Adopting this runbook
### 1. Check that your service qualifies
The runbook tells on-call that nothing needs rescuing during an outage. That is only true if every line
here holds. **If one doesn't, fix the service first.**

| Your service must have | Why the runbook needs it | How to check |
|---|---|---|
| The accepted item and the "still to send" record saved in **one transaction**, before the client gets a yes | Otherwise an accepted item can vanish | Kill the service right after an accept; the item must still be sent |
| **One identifier per item**, created once and used on every attempt | Makes retries recognisable | Look at two attempts of one item in the logs |
| A downstream that **recognises a repeated identifier**, or another way to make repeats harmless | Otherwise every timeout risks doing the work twice | Send the same item twice on purpose |
| Retries that **continue by themselves**, with a limit on calls at the same time | On-call must not have to resend by hand | Block the downstream for 10 minutes, then unblock it |
| **"Delayed" shown differently from "failed"** | People re-enter what they think has failed | Read the status text as a customer would |
| A command that **makes all delayed items due now** | Step 3 below | Run it twice; the second run must do no harm |
| A way to **check every item by its identifier** | Totals hide one lost item behind one duplicate | Plant one lost and one duplicate item; both must be found |

### 2. Choose the numbers from your customer's deadline
Start from the moment a customer would notice, and work back.

| Number | Rule | Noordkade |
|---|---|---|
| Customer notices | Ask them; don't guess | 15 min |
| Shown as delayed | Before they notice, with time to read it | 10 min |
| Page: oldest unfinished item | At most a third of the deadline, but above your slowest normal case | 5 min (normal maximum: under 2 min) |
| Page: downstream not answering | As soon as normal failures can't explain it | circuit breaker not closed for 1 min |
| Downstream call timeout | Above its slowest normal answer | 20 s (normal: 8 s) |

Then check that a normal busy day never reaches a page. A page that fires on normal days gets ignored.

### 3. Fill in the placeholders
| Placeholder | Meaning | Noordkade |
|---|---|---|
| `<service>`, `<downstream>` | Your service; the system it depends on | order intake; warehouse |
| `<item>` | The unit of work | order |
| `<deadline>`, `<delayed after>`, `<oldest page>` | From step 2 | 15, 10 and 5 min |
| `<list delayed>`, `<replay delayed>`, `<lookup one>` | Your three commands | `ops delayed list`, `ops delayed replay`, `ops lookup` |
| `<reconcile>` | Your check by identifier | `npm run reconcile` |
| `<business team>` | Who decides about possible duplicates and rejected items | customer service |
| `<call limit>` | Calls at the same time the downstream allows; keep some free for lookups | 20, of which we use 16 |
| `<dashboard>`, `<logs>` | Where to look | Grafana; container logs |

### 4. Prove it with a drill
Do this before you rely on the runbook, and after every change to retries, timeouts or alerts.
1. Send normal load in a test environment and block the downstream for longer than `<delayed after>`.
2. Let someone who did **not** write the runbook follow it. Write down every question they ask.
3. Record four times: outage starts, page arrives, first item shown as delayed, last delayed item done.
4. Run `<reconcile>`. **Passed** means: every item accounted for by identifier, none done twice, and the page
   came before a customer could notice.
5. Fix the runbook with the questions from step 2.

---

# Runbook: `<service>`

For the on-call engineer and `<business team>`.

**Always true:**
- An accepted `<item>` is never lost: it is saved together with the record that it must be sent.
- An `<item>` is never done twice: every attempt uses the same identifier.

So your job is to **confirm, communicate and verify**, not to rescue `<item>`s.

| Command | What it does |
|---|---|
| `<list delayed>` | Delayed `<item>`s, oldest first |
| `<replay delayed>` | Makes them all due now; stays within `<call limit>` |
| `<lookup one>` | Asks `<downstream>` about ONE `<item>`. Never in a loop |
| `<reconcile>` | Checks every `<item>` by identifier |

## 1. `<downstream>` is down
**What you see,** in this order: `<downstream>` stops answering (page); the oldest `<item>` passes
`<oldest page>` (page); `<item>`s are shown as delayed after `<delayed after>` (page).

**What to do:**
1. **Confirm.** Run `<lookup one>` on the oldest open `<item>`, at most once a minute.
2. **Change nothing while it is down.** The service keeps accepting and saving. Don't restart it, and don't
   mark `<item>`s as failed: people would enter them again.
3. **Tell people.** `<downstream>`'s team: it is down since `<time>`. `<business team>`: `<item>`s are
   delayed, not lost, and nobody needs to enter them again.
4. **When a lookup answers,** run `<replay delayed>` once.
5. **Watch it drain** on `<dashboard>`: open and delayed `<item>`s fall to zero, and calls stay within
   `<call limit>`.
6. **Hand over** possible duplicates and rejected `<item>`s to `<business team>`.

**Done when** nothing is delayed, every page has cleared, and `<reconcile>` or your health check is clean.

## 2. Possible duplicates and rejected `<item>`s (`<business team>`)
- **Held as a possible duplicate:** ask the customer. Close it if it is a repeat; release it if it is
  real. **If in doubt, release it:** a repeat costs money, but a real `<item>` that never arrives breaks a promise.
  *Adopting: agree this rule with the business. Some would choose the opposite.*
- **Rejected by `<downstream>`:** finished, with a reason. Help the customer enter a corrected one.

## 3. A sender process crashed
**By itself:** its `<item>`s are picked up by another process after `<lease time>`, with the same identifier.
**What to do:** start it again. **Done when** all replicas are running and the oldest `<item>` is normal.

## 4. `<service>` or its database restarted
**By itself:** clients that got an error send again, and known identifiers get the original answer.
**What to do:** bring it back and check its health. If it was down for longer than `<client retry window>`, ask
those clients to resend; that is safe.
**Done when** requests succeed again and the pages have cleared.

## 5. Which signals page
- **Page:** only what leads to a customer noticing, early enough to act.
- **Warn on the dashboard:** everything that is unusual but handled.
- **Never page:** work for `<business team>`. It waits for office hours.
