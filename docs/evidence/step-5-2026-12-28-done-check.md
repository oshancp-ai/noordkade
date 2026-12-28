# Step 5 done-check (2026-12-28)

**Done-check (PLAN Step 5):** certification runs over the full schedule, once with recorded share 0
and once with 1: reconciler OK for every order. Peak-hour results come from the real-time hour.
Schedule and compression are recorded in `docs/evidence/`.

**Result: passed.** The full write-up is `step-5-2026-12-28-certification.md`.

## 1. Reconciler OK for every order
```
$ tools/run/cert.sh 0      # step5-cert-share0-20261222-132804
  verdicts: OK 7078, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0
RESULT: OK, every logical order reconciled
reconciler exit code: 0; detection exit code: 0

$ tools/run/cert.sh 1      # step5-cert-share1-20261228-185118
  verdicts: OK 7077, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0
RESULT: OK, every logical order reconciled
reconciler exit code: 0; detection exit code: 0
```
Reports: `step-5-2026-12-22-reconcile-share0.json`, `step-5-2026-12-28-reconcile-share1.json`.
Neither run is marked INVALID. The four attempts that were stopped or never started are listed in the
write-up.

## 2. Peak-hour results from the real-time hour
Both summaries report the window 16:00–17:30 local at speed 1. Both detection reports are PASS:

| | Share 0 | Share 1 |
|---|---|---|
| First page after the outage started | 122.6 s | 119.4 s |
| Page lead over the first possible user problem | 474.8 s | 477.5 s |
| Largest backlog | 366 | 366 |
| Drain from the replay to 0 DELAYED | 292 s | 352 s |

Files: `summary-share<N>.json`, `detection-share<N>.{json,md}`, `alerts-share<N>.jsonl`.

## 3. Schedule and compression
`step-5-2026-12-28-schedule-certification.json` lists every segment with its speed and real minutes.
Timeouts caused only by compression: 0 in both runs.

## 4. Scenarios
- **(a) Outage, page, replay, drain:** shown in both runs (`oncall-share<N>.jsonl`).
- **(b) Re-entries:** 13 and 12, all closed. 4 top-ups in each run, all released. They came before
  the replay (7 / 7) and during the drain (6 / 5). None came after it, reported as measured (agreed
  2026-12-22).
- **(c) Worker killed mid-call:** the summary check is `ok=true` in both runs. The leased order was
  resent after its lease ran out and has 1 warehouse record.
- **(d) Postgres restart (not part of the gate):** the first run was **NOT OK** (1 LOST), because it
  stopped before that order's client resent it. With a later stop time, the rerun is OK:
```
$ tools/run/dbrestart.sh   # step5-dbrestart-20261228-214141
  verdicts: OK 408, LOST 0, DUPLICATED 0, UNEXPECTED 0, UNFINISHED 0
reconciler exit code: 0
```

## 5. Code unchanged since the first gate run started
```
$ find src tools test package.json package-lock.json docker-compose.yml ops sim -type f -newermt '2026-12-22 13:28:00'
tools/run/dbrestart.sh
```
That one change is the stop time for (d). The gate runs don't use the script.

## 6. Tests
```
$ npm run typecheck                        rc=0
$ npx vitest run --reporter=verbose        rc=0   Test Files 30 passed (30), Tests 277 passed (277)
$ npm run test:alerts                      rc=0   13 rules found, promtool and amtool SUCCESS
```
Logs: `step-5-2026-12-28-tests.log`, `step-5-2026-12-28-alert-rules.log`.

## 7. Requirement-driven defaults
None changed, so REQUIREMENTS.md is unchanged. New setting: `ONCALL_POLL_INTERVAL_MS` (60 s, test
tooling). The `WORKER_ID` default now has a random suffix (ADR, "Recovery").
