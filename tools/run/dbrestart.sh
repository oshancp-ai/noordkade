#!/usr/bin/env bash
# Scenario (d), not part of the gate: Postgres goes down mid-peak and comes back.
# Schedule `dbrestart`: day 2 15:50-16:00 at speed 10, 16:00-16:30 REAL TIME, then speed 60.
# No warehouse outage. At 16:10 (virtual) Postgres is stopped for DOWN_S real seconds (default
# 60) and started again: intake answers 503, the clients resend (rep every minute, chain the
# same batch, portal re-click), the relay reconnects; then the reconciler checks every order.
#   tools/run/dbrestart.sh [share 0|1, default 0]
# Writes docs/evidence/step-5-<date>-{reconcile,summary}-dbrestart.json, alerts-dbrestart.jsonl,
# dbrestart.json (the stop/start times). About 50 real minutes.
# WARNING: empties the orders/outbox/keys tables of the local Compose Postgres.
set -euo pipefail
cd "$(dirname "$0")/../.."
source tools/run/awake.sh
SHARE="${1:-0}"
DOWN_S="${DOWN_S:-60}"
export RUN_ID="step5-dbrestart-$(date +%Y%m%d-%H%M%S)"
export RUN_SCHEDULE=dbrestart
export WAREHOUSE_TIMEOUT_RECORDED_SHARE="$SHARE"
export WAREHOUSE_OUTAGE_MINUTES=0
export LOG_LEVEL="${LOG_LEVEL:-info}"
source tools/run/common.sh
FROM=2026-12-31T15:50:00+01:00
TO=2026-12-31T16:30:00+01:00
# Past 1 Jan 06:12:40, when the tablet of L-005857 (503 during the stop, then offline) resends.
STOP=2027-01-01T07:00:00+01:00
AT=2026-12-31T16:10:00+01:00

say "run $RUN_ID: schedule=$RUN_SCHEDULE share=$SHARE; Postgres down at $AT for ${DOWN_S} s; orders arriving $FROM to $TO"
start_stack warehouse-sim intake worker prometheus alertmanager alertsink grafana
start_watchdog
start_csactor
(
  set -e
  stopped="$(npm run -s run:at -- "$AT")"
  docker compose stop postgres >>"$LOG" 2>&1
  sleep "$DOWN_S"
  started="$(node -e 'console.log(JSON.stringify({atReal:new Date().toISOString()}))')"
  docker compose start postgres >>"$LOG" 2>&1
  until docker compose exec -T postgres pg_isready -q -U noordkade; do sleep 1; done
  healthy="$(node -e 'console.log(JSON.stringify({atReal:new Date().toISOString()}))')"
  printf '{"stopped":%s,"startRequested":%s,"ready":%s,"downSeconds":%s}\n' "$stopped" "$started" "$healthy" "$DOWN_S" >"runs/$RUN_ID/dbrestart.json"
  echo "[$(date +%T)] Postgres back: $(cat "runs/$RUN_ID/dbrestart.json")" >>"$LOG"
) &
DB_PID=$!
say "load generator started"
run_loadgen --from "$FROM" --to "$TO" --stop-at "$STOP"
say "load generator finished: $(tail -1 "runs/$RUN_ID/loadgen.log")"
wait "$DB_PID"
wait_until_settled 60
stop_group "$CS_PID"
save_circuit_events

reconcile "$OUT/step-5-$DAY-reconcile-dbrestart.json"
npm run -s run:summary -- --run-id "$RUN_ID" --out "$OUT/step-5-$DAY-summary-dbrestart.json" >/dev/null
cp "runs/$RUN_ID/alerts.jsonl" "$OUT/step-5-$DAY-alerts-dbrestart.jsonl" 2>/dev/null || say "no alerts.jsonl"
cp "runs/$RUN_ID/dbrestart.json" "$OUT/step-5-$DAY-dbrestart.json" 2>/dev/null || say "no dbrestart.json"
say "reconciler exit code: $RC"
exit "$RC"
