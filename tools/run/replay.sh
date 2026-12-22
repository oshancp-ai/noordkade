#!/usr/bin/env bash
# Full two-day replay (Step 3 done-check): no outage, recorded share 0 or 1, reconciled.
#   tools/run/replay.sh <share 0|1> [schedule, default replay]
# Resets the order tables, restarts the stack on a shared clock, runs the load generator and the
# customer-service actor, waits until no order is open, then reconciles and summarises.
# WARNING: empties the orders/outbox/keys tables of the local Compose Postgres.
set -euo pipefail
cd "$(dirname "$0")/../.."
source tools/run/awake.sh
SHARE="${1:?usage: tools/run/replay.sh <share 0|1> [schedule]}"
export RUN_ID="step3-share${SHARE}-$(date +%Y%m%d-%H%M%S)"
export RUN_SCHEDULE="${2:-replay}"
export WAREHOUSE_TIMEOUT_RECORDED_SHARE="$SHARE"
export WAREHOUSE_OUTAGE_MINUTES=0
export LOG_LEVEL="${LOG_LEVEL:-info}"
source tools/run/common.sh

say "run $RUN_ID: schedule=$RUN_SCHEDULE share=$SHARE outage=off"
start_stack warehouse-sim intake worker
start_watchdog
start_csactor
say "load generator started"
run_loadgen
say "load generator finished: $(tail -1 "runs/$RUN_ID/loadgen.log")"
wait_until_settled 360
stop_group "$CS_PID"
save_circuit_events

reconcile "$OUT/step-3-$DAY-reconcile-share$SHARE.json"
npm run -s run:summary -- --run-id "$RUN_ID" --out "$OUT/step-3-$DAY-summary-share$SHARE.json" >/dev/null
say "summary written to $OUT/step-3-$DAY-summary-share$SHARE.json"
exit "$RC"
