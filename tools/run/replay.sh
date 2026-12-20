#!/usr/bin/env bash
# Full two-day replay (Step 3 done-check): no outage, recorded share 0 or 1, reconciled.
#   tools/run/replay.sh <share 0|1> [schedule, default replay]
# Resets the order tables, restarts the stack on a shared clock, runs the load generator and the
# customer-service actor, waits until no order is open, then reconciles and summarises.
# WARNING: empties the orders/outbox/keys tables of the local Compose Postgres.
set -euo pipefail
cd "$(dirname "$0")/../.."
SHARE="${1:?usage: tools/run/replay.sh <share 0|1> [schedule]}"
SCHEDULE="${2:-replay}"
DAY="$(date +%F)"
export RUN_ID="step3-share${SHARE}-$(date +%Y%m%d-%H%M%S)"
export RUN_SCHEDULE="$SCHEDULE"
export WAREHOUSE_TIMEOUT_RECORDED_SHARE="$SHARE"
export WAREHOUSE_OUTAGE_MINUTES=0
export LOG_LEVEL="${LOG_LEVEL:-info}"
DB_URL=postgres://noordkade:noordkade@localhost:5432/noordkade
OUT=docs/evidence
mkdir -p "runs/$RUN_ID"
LOG="runs/$RUN_ID/run.log"
say() { echo "[$(date +%T)] $*" | tee -a "$LOG"; }

say "run $RUN_ID: schedule=$RUN_SCHEDULE share=$SHARE outage=off"
docker compose stop worker intake >/dev/null
docker compose exec -T postgres psql -q -U noordkade -d noordkade -c "TRUNCATE idempotency_keys, outbox, order_lines, orders" >>"$LOG"
export RUN_REAL_START="$(node -e 'console.log(new Date(Date.now() + 60000).toISOString())')"
say "RUN_REAL_START=$RUN_REAL_START"
docker compose up -d --force-recreate --wait warehouse-sim intake worker >>"$LOG" 2>&1
say "stack up: $(docker compose ps --format '{{.Name}}={{.Status}}' | tr '\n' ' ')"

npm run -s csactor >"runs/$RUN_ID/csactor.log" 2>&1 &
CS_PID=$!
trap 'kill $CS_PID 2>/dev/null || true' EXIT
say "load generator started"
npm run -s loadgen >"runs/$RUN_ID/loadgen.log" 2>&1
say "load generator finished: $(tail -1 "runs/$RUN_ID/loadgen.log")"

open_orders() {
  docker compose exec -T postgres psql -At -U noordkade -d noordkade \
    -c "SELECT count(*) FROM orders WHERE state IN ('RECEIVED','SUBMITTING','RETRY_WAIT','HELD')"
}
for i in $(seq 1 360); do
  n="$(open_orders)"
  [ "$n" = "0" ] && break
  [ $((i % 6)) = 1 ] && say "waiting: $n order(s) still open"
  sleep 10
done
say "open orders at the end: $(open_orders)"
kill $CS_PID 2>/dev/null || true

docker compose logs worker --no-log-prefix 2>/dev/null | grep -E '"msg":"circuit (open|half-open|closed)"' >"runs/$RUN_ID/circuit-events.jsonl" || true
say "circuit transitions: $(wc -l <"runs/$RUN_ID/circuit-events.jsonl")"

set +e
npm run -s reconcile -- --ledger "runs/$RUN_ID/ledger.jsonl" --db-url "$DB_URL" --sim-url http://localhost:8090 \
  --out "$OUT/step-3-$DAY-reconcile-share$SHARE.json" | tee "runs/$RUN_ID/reconcile.txt"
RC=${PIPESTATUS[0]}
set -e
say "reconciler exit code: $RC"
npm run -s run:summary -- --run-id "$RUN_ID" --out "$OUT/step-3-$DAY-summary-share$SHARE.json" >/dev/null
say "summary written to $OUT/step-3-$DAY-summary-share$SHARE.json"
exit "$RC"
