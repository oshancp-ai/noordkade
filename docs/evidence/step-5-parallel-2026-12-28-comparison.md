# Parallel certification pair compared with the solo runs

**Result: with a corrected reconciler rule, every limit set before the run is met.** As first
judged, share 0 was **NOT OK**: 1 of 7,078 orders was UNEXPECTED. The reconciler's rule for that
order contradicted PLAN intake rule 5. The rule was corrected **after** the run and the saved run
data was judged again; the pair was not run again. Share 1 was OK as first judged. The committed
Step 5 solo runs remain the gate 1 evidence.

## Runs
`tools/run/cert-pair.sh`, pair `cert-pair-20261228-232939`, real time 2026-12-28 23:29:39 → 01:09:42
(100 min for both; 134.5 min each solo). Schedule `certification-2026-12-28`
(`step-5-parallel-2026-12-28-schedule-certification.json`).

| | Share 0 | Share 1 |
|---|---|---|
| Stack | 1 (`noordkade`) | 2 (`noordkade2`) |
| Run ID | `step5-cert-share0-20261228-232939` | `step5-cert-share1-20261228-232939` |
| Reconciler during the run | **NOT OK, exit 1**: OK 7077, UNEXPECTED 1, others 0 (`reconcile-share0.json`) | **OK 7077**, others 0, exit 0 (`reconcile-share1.json`) |
| Judged again with the corrected rule | **OK 7078**, others 0, exit 0 (`reconcile-share0-rejudged.json`) | not needed: the change only affects an UNEXPECTED verdict |

The code did not change during the pair: the checksum over `src tools sim test ops`,
`docker-compose.yml` and `package.json` was the same before and after.

## The order that was NOT OK: `L-006353-R`
| Virtual (31 Dec, local) | What | Source |
|---|---|---|
| 16:47:10 | Original portal order `L-006353` accepted (NK-2026-064077); planted fault: discontinued product | ledger |
| 17:02:10 | The customer sees it DELAYED and decides to re-enter it | ledger |
| 17:02:29 | The warehouse answers 422: the original is FAILED | worker log |
| 17:03:59 | The repeat is accepted (NK-2026-064402) | ledger, intake log |
| 17:04:46 | The warehouse answers 422 for the same reason: the repeat is FAILED | worker log |

- **The service followed the plan:** intake rule 5 holds a repeat only if the earlier order is not
  FAILED, and the Step 2 done-check says "identical re-entry after a FAILED original is accepted".
- **The reconciler did not:** it expected every re-entry to end CLOSED_DUPLICATE.
- **Not directly caused by the parallel setup or the compression:** it happened in the real-time
  window and depends on when the customer looks. In share 1 the customer already saw FAILED at that
  look, so did not re-enter.

**Corrected rule.** A re-entry that ended FAILED is OK only if all of these hold: its original was
planned as a warehouse rejection; both are a single order, FAILED with the same reason; the repeat was
never held; and the warehouse recorded neither. Tests cover the cases that must stay NOT OK.
Limit of the rule: it can't check that the original had already FAILED when the repeat came in,
because no time of failure is stored. For this order the worker log shows it.

**Judged again** from the ledger, a dump of the database and the warehouse dump, both taken at 01:10
real, before the rule was changed. Of the 7,078 judgements, only `L-006353-R` differs from the first
report.

## Limits set before the run
| Check | Solo, share 0 / 1 | Limit | Pair, share 0 | Pair, share 1 |
|---|---|---|---|---|
| Reconciler | OK 7078 / OK 7077 | all OK, exit 0 | first NOT OK (1 UNEXPECTED); **OK 7078 with the corrected rule** | OK 7077 |
| Worker-kill check | ok | ok | ok | ok |
| First page after the outage starts | 122.6 / 119.4 s | ≤ 140 s | 117.7 s | 127.6 s |
| False pages; 5xx in the outage; timeouts in real time | 0 | 0 | 0; 0; 0 | 0; 0; 0 |
| Intake p99 in the outage, `/orders` | 25 ms | ≤ 50 ms | 25 ms | 24 ms |
| Intake p99 in the outage, `/chain-batches` | 483 ms | ≤ 1 s | 965 ms | 483 ms |
| Largest backlog; ever DELAYED | 366; 121 | within 10% | 366; 121 | 366; 121 |
| DELAYED drained | 17:05–17:06 | before 17:15 | 17:03:40 | 17:02:50 |

Page lead over the first possible user-visible problem: 479.5 s / 469.1 s (solo 474.8 / 477.5 s).

**The 965 ms is close to the limit.** It is estimated from coarse histogram buckets; the slowest
batch the client measured in the outage took 547 ms (share 1: 505 ms). Step 4 also gave 965 ms, on
a single stack.

## Reported without a limit
- **503s caused by the compression.** At ×120, `BATCH_DEADLINE_MS` (20 s virtual) is about 0.17 s real.
  Some chain batches took about 21 s virtual and got a 503. The chain resent them and every order was
  accepted. This was not predicted before the run (client timeouts were). The solo runs had none.

| Batch | Sent (virtual, local) | Orders, share 0 | Orders, share 1 |
|---|---|---|---|
| B-00101 | 30 Dec 15:02:52 | 12 | – |
| B-00102 | 30 Dec 15:06:36 | 13 | 13 |
| B-00186 | 31 Dec 09:20:48 | 13 | – |
| B-00215 | 31 Dec 11:24:01 | 15 | – |
| Total | | 53 | 13 |

- **Client timeouts and answered-but-resent warehouse calls:** 0 in every segment, both shares.
- **Re-entries (before the replay / during the drain / after it):** 7 / 6 / 0 and 7 / 4 / 1. The one
  after the drain was held and closed: the first time that phase was seen in a real run.
- **Load average (20 cores):** mean 2.2, highest 6.1; during the outage at most 4.1.
