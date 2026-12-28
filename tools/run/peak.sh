#!/usr/bin/env bash
# Peak-hour run with the 20-minute outage (Step 4 done-check: page before the first user-visible
# problem). Schedule `peak`: day 2 15:00-16:00 at speed 10 (lead-in), 16:00-17:30 REAL TIME,
# then speed 60. The load generator sends the orders that reach intake 15:00-17:30 and stops
# at 19:00; the outage runs 16:40-17:00 (A1). About 100 real minutes.
#   tools/run/peak.sh [share 0|1, default 0]
# Writes docs/evidence/step-4-<date>-{detection.json,detection.md,alerts.jsonl,reconcile-peak.json}.
# WARNING: empties the orders/outbox/keys tables of the local Compose Postgres.
set -euo pipefail
cd "$(dirname "$0")/../.."
source tools/run/awake.sh
SHARE="${1:-0}"
export RUN_ID="step4-peak-share${SHARE}-$(date +%Y%m%d-%H%M%S)"
export RUN_SCHEDULE=peak
export WAREHOUSE_TIMEOUT_RECORDED_SHARE="$SHARE"
unset WAREHOUSE_OUTAGE_MINUTES WAREHOUSE_OUTAGE_START # defaults: day 2 16:40, 20 minutes (A1)
export LOG_LEVEL="${LOG_LEVEL:-info}"
source tools/run/common.sh
FROM=2026-12-31T15:00:00+01:00
TO=2026-12-31T17:30:00+01:00
STOP=2026-12-31T19:00:00+01:00

say "run $RUN_ID: schedule=$RUN_SCHEDULE share=$SHARE outage=16:40 for 20 min; orders arriving $FROM to $TO"
# Detection services restart too, so no alert state carries over from earlier runs.
start_stack warehouse-sim intake worker prometheus alertmanager alertsink grafana
start_watchdog
start_csactor
say "load generator started"
run_loadgen --from "$FROM" --to "$TO" --stop-at "$STOP"
say "load generator finished: $(tail -1 "runs/$RUN_ID/loadgen.log")"
wait_until_settled 60
stop_group "$CS_PID"
save_circuit_events

reconcile "$OUT/step-4-$DAY-reconcile-peak.json" # information only: Step 4 is not a gate
cp "runs/$RUN_ID/alerts.jsonl" "$OUT/step-4-$DAY-alerts.jsonl" 2>/dev/null || say "no alerts.jsonl"
set +e
npm run -s run:detection -- --run-id "$RUN_ID" --prometheus-url "$PROM_URL" --out "$OUT/step-4-$DAY-detection" | tee -a "$LOG"
DRC=${PIPESTATUS[0]}
set -e
say "detection verdict exit code: $DRC (reconciler: $RC)"
exit "$DRC"
