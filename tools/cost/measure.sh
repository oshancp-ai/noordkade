#!/usr/bin/env bash
# Measurement runs for COST.md (Step 6), about 30 real minutes on stack 1. Not gate evidence.
#   tools/cost/measure.sh
# 1. Idle: the full stack in real time without orders, IDLE_S seconds (default 600).
# 2. A normal day: 2,200 orders on day 1 (07:00-19:00) at speed 60, no outage, cut at 20:00 (so
#    offline tablets that replay on a later day are left out).
# Writes runs/<RUN_ID>/{idle,normal}.json.
# WARNING: empties the orders/outbox/keys tables of the local Compose Postgres.
set -euo pipefail
cd "$(dirname "$0")/../.."
source tools/run/awake.sh
export RUN_ID="step6-measure-$(date +%Y%m%d-%H%M%S)"
export WAREHOUSE_OUTAGE_MINUTES=0 LOG_LEVEL=info
source tools/run/common.sh
D="runs/$RUN_ID"
M=(npx tsx tools/cost/measure.ts)
SERVICES=(warehouse-sim intake worker prometheus alertmanager alertsink grafana)

export RUN_SCHEDULE=realtime
say "idle run ($RUN_ID), ${IDLE_S:-600} s"
start_stack "${SERVICES[@]}"
start_watchdog
sleep 60 # start-up work is not idle work
"${M[@]}" snapshot --prefix "$COMPOSE_PROJECT_NAME" --prom-url "$PROM_URL" --out "$D/before.json" >/dev/null
FROM="$(date -u +%FT%TZ)"
sleep "${IDLE_S:-600}"
TO="$(date -u +%FT%TZ)"
"${M[@]}" snapshot --prefix "$COMPOSE_PROJECT_NAME" --prom-url "$PROM_URL" --out "$D/after.json" >/dev/null
"${M[@]}" usage --prefix "$COMPOSE_PROJECT_NAME" --prom-url "$PROM_URL" --from "$FROM" --to "$TO" \
  --before "$D/before.json" --after "$D/after.json" --out "$D/idle.json" >/dev/null
say "idle measured"

export RUN_SCHEDULE='{"name":"normal-day","segments":[{"from":"2026-12-30T06:58:00+01:00","speed":60}]}'
export LOAD_TOTAL_ORDERS=4000 LOAD_DAY1_SHARE=0.55 # day 1 = 2,200 new orders
say "normal day"
start_stack "${SERVICES[@]}"
start_csactor
run_loadgen --from 2026-12-30T07:00:00+01:00 --to 2026-12-30T19:00:00+01:00 --stop-at 2026-12-30T20:00:00+01:00
say "load generator: $(tail -1 "$D/loadgen.log")"
stop_group "$CS_PID"
"${M[@]}" orders --prefix "$COMPOSE_PROJECT_NAME" --db-url "$DATABASE_URL" --out "$D/normal.json" >/dev/null
say "normal day measured; open orders: $(open_orders)"
