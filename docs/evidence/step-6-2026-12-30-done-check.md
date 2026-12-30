# Step 6 done-check (2026-12-30)

**Result: every item passes.** One existing test failed once along the way, see "Tests".

| Done-check (PLAN) | Proof | Result |
|---|---|---|
| Every price names eu-central-1, with URL and date | `test/cost`: "every price has eu-central-1, a source URL and a lookup date"; second check below | pass, 20 of 20 |
| Both per-1,000 figures present | `npm run cost`, below | pass |
| Every accepted failure mode in the ADR | Checklist below | pass |
| Every assumption in the ADR | `test/cost`: "the ADR lists every assumption of REQUIREMENTS.md" (A1–A15) | pass |

## Cost
```
$ npm run cost
|  | Per 1,000 orders | Arithmetic |
| --- | --- | --- |
| **Normal volume** (2,200 a day) | **$3.31** | $7.27 a day ÷ 2.2 + $0.0008 |
| **Quarter end** (7,000 in two days) | **$2.08** | 2 × $7.27 ÷ 7 + $0.0008 |
| The whole month with a quarter end | $3.18 | $221.23 ÷ 69.5 + $0.0008 |
docs/COST.md updated
```
**Prices, checked a second way.** A separate Python script, not the code that wrote the table, downloaded the
AWS lists again and compared them with the table in `COST.md`:
```
20 of 20 prices in COST.md equal a fresh AWS download
```

## Measurements
- **File:** `step-6-2026-12-30-measurements.json`. Not gate evidence.
- **Quarter end:** read from the certification pair of 28 December (both stacks' databases, container logs
  and Prometheus data) before the new run emptied stack 1.
- **Idle and normal day:** `tools/cost/measure.sh`, run `step6-measure-20261230-140406`, 14:04–14:30. The
  normal day ended with 2,156 FULFILLED, 26 FAILED and no open orders. It was not reconciled.
- **Machine:** a laptop with other programs open, including an Elasticsearch container of another project.
  Load average 3.3 at the start of the idle period and 1.9 at the end, of 20 cores. Price downloads ran
  during the idle period. Idle CPU, and so CPU per 1,000 orders, is rough; no cost depends on it.
- **Not measured:** Postgres memory in the peak hour, and anything on AWS itself.

## Accepted limits → where the ADR names them
| Limit | Known from | In the ADR |
|---|---|---|
| Portal re-click after 10 min | ADR | "Portal re-click more than 10 minutes…" |
| Rep re-entry after 3 days without an answer | ADR | "Rep re-entry after the app's 3-day give-up…" |
| Re-entry with changed contents | ADR | "Re-entry with changed contents…" |
| Genuine top-up held | ADR | "Genuine top-ups held…" |
| Intake down for longer than the chain's resends | ADR, RUNBOOK 4 | "Outage longer than the chain's resend window…" |
| Early outage orders miss 15 min | ADR | "Orders accepted early in a long warehouse outage…" |
| No ordering guarantee | ADR | "No ordering guarantee…" |
| One database | ADR | "One database for everything" (rewritten) |
| 60 s database stop sends no page | PROGRESS, Step 5 issue 3 | "A short database stop sends no page" (new) |
| One intake process | Compose file | "One intake process" (new) |
| Circuit state per replica | PROGRESS, Step 3 item 5 | "Each relay replica learns on its own…" (new) |
| `accepted_at` order of racing requests | PROGRESS, Step 2 item 4 | "Racing identical requests…" (new) |
| No archive job | `src/intake/purge.ts` | "Orders are not archived yet" (new) |
| 429 and failure-ratio warnings only in tests | PROGRESS, Step 5 issue 7; not in any of the four runs' alert logs | "Some warnings have only been seen in tests" (new) |
| Compression effects | PLAN, Step 5 | "Test-only" |

## Tests
| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test`, first run | **1 failed**, 292 passed |
| `npm test`, three more runs | 293 passed each time (`step-6-2026-12-30-tests.log` is the last) |
| `npm run test:alerts` | exit 0 (`step-6-2026-12-30-alert-rules.log`) |

**The failure:** `test/metrics/relay-metrics.test.ts`, "counts 2xx, 409, 422, 503 and timeout…", from Step 4. It
runs at ×100 and expects a simulated 8 s call to be measured under 15 s, so 70 ms of real delay breaks it. The
first run shared the machine with the alert checks, a price download and the full stack. The test alone then
passed 12 of 12 times. It was not changed; Step 6 changes nothing in `src/` or `sim/`.
