# Shared parts of the scripted runs (replay.sh, peak.sh). Source after setting RUN_ID,
# RUN_SCHEDULE and the WAREHOUSE_* variables. Needs: docker compose, node/npm on PATH.
# NK_STACK=1 (default) is the normal stack; NK_STACK=2 is a second, fully separate one (own Compose
# project, containers, volumes and host ports), so two runs can go side by side (cert-pair.sh).
NK_STACK="${NK_STACK:-1}"
case "$NK_STACK" in
  1) export COMPOSE_PROJECT_NAME=noordkade NK_PG_PORT=5432 NK_INTAKE_PORT=8080 NK_SIM_PORT=8090 \
       NK_PROM_PORT=9090 NK_AM_PORT=9093 NK_GRAFANA_PORT=3000 ;;
  2) export COMPOSE_PROJECT_NAME=noordkade2 NK_PG_PORT=15432 NK_INTAKE_PORT=18080 NK_SIM_PORT=18090 \
       NK_PROM_PORT=19090 NK_AM_PORT=19093 NK_GRAFANA_PORT=13000 ;;
  *) echo "NK_STACK must be 1 or 2 (got \"$NK_STACK\")" >&2; exit 2 ;;
esac
# Read by src/config, so every tool started from a run script talks to this stack.
export DATABASE_URL="postgres://noordkade:noordkade@localhost:$NK_PG_PORT/noordkade"
export INTAKE_URL="http://localhost:$NK_INTAKE_PORT"
export WAREHOUSE_URL="http://localhost:$NK_SIM_PORT"
PROM_URL="http://localhost:$NK_PROM_PORT"
OUT=docs/evidence
DAY="$(date +%F)"
mkdir -p "runs/$RUN_ID"
LOG="runs/$RUN_ID/run.log"
say() { echo "[$(date +%T)] $*" | tee -a "$LOG"; }

# Empty the order tables and restart the given services on a clock that starts in 60 s.
# WARNING: empties the orders/outbox/keys tables of this stack's Postgres.
start_stack() {
  docker compose build >>"$LOG" 2>&1 # images always match the code under test
  docker compose stop worker intake >/dev/null
  docker compose up -d --wait postgres >>"$LOG" 2>&1
  # A new stack has no tables yet. No RUN_SCHEDULE here: its start time is only set below.
  env -u RUN_SCHEDULE npm run -s migrate >>"$LOG" 2>&1
  docker compose exec -T postgres psql -q -U noordkade -d noordkade -c "TRUNCATE idempotency_keys, outbox, order_lines, orders" >>"$LOG"
  RUN_REAL_START="$(node -e 'console.log(new Date(Date.now() + 60000).toISOString())')"
  export RUN_REAL_START
  say "RUN_REAL_START=$RUN_REAL_START"
  docker compose up -d --force-recreate --wait "$@" >>"$LOG" 2>&1
  say "stack up: $(docker compose ps --format '{{.Name}}={{.Status}}' | tr '\n' ' ')"
}

# Background helpers run in their own process group (setsid), so stopping one stops npm, tsx and
# node together. (Killing only npm's PID left actors running after the Step 3 runs.)
CS_PID=""
LG_PID=""
WD_PID=""
OC_PID=""
KW_PID=""
stop_group() { [ -n "$1" ] && kill -TERM -- "-$1" 2>/dev/null || true; }
cleanup() {
  stop_group "$CS_PID"
  stop_group "$LG_PID"
  stop_group "$OC_PID"
  stop_group "$KW_PID"
  [ -n "$WD_PID" ] && kill "$WD_PID" 2>/dev/null || true
}
trap cleanup EXIT

start_csactor() {
  setsid npm run -s csactor >"runs/$RUN_ID/csactor.log" 2>&1 &
  CS_PID=$!
}

# Scripted on-call (RUNBOOK.md): page -> lookup -> replay -> drain, logged to runs/<id>/oncall.jsonl.
start_oncall() {
  setsid npm run -s oncall >"runs/$RUN_ID/oncall.log" 2>&1 &
  OC_PID=$!
}

# Scenario (c): kill a relay worker mid-call at the given virtual time, start it again 30 s later.
start_kill_worker() {
  setsid npm run -s run:kill-worker -- --at "$1" --container "$COMPOSE_PROJECT_NAME-worker-1" >"runs/$RUN_ID/kill-worker.log" 2>&1 &
  KW_PID=$!
}

# Run the load generator (args passed through) in its own group and wait for it. If the
# watchdog sees a suspend, the run is aborted and marked INVALID.
run_loadgen() {
  setsid npm run -s loadgen -- "$@" >"runs/$RUN_ID/loadgen.log" 2>&1 &
  LG_PID=$!
  wait "$LG_PID"
}

abort_run() {
  say "ABORT: $1"
  echo "$1" >"runs/$RUN_ID/INVALID"
  cleanup
  exit 3
}

# Watchdog: `sleep` does not count time suspended, wall-clock time does. A wall-clock step much
# larger than the sleep means the machine was suspended (or the clock was set): the shared
# virtual clock has jumped, so the run is no longer valid.
start_watchdog() {
  local main=$$
  (
    last=$(date +%s)
    while sleep 5; do
      now=$(date +%s)
      if [ $((now - last)) -gt 30 ]; then
        echo "$((now - last))" >"runs/$RUN_ID/.clock-jump"
        kill -USR1 "$main"
        exit 0
      fi
      last=$now
    done
  ) &
  WD_PID=$!
  trap 'abort_run "real time jumped $(cat "runs/$RUN_ID/.clock-jump" 2>/dev/null) s between two 5 s checks (suspend?): the shared clock is broken"' USR1
}

open_orders() {
  docker compose exec -T postgres psql -At -U noordkade -d noordkade \
    -c "SELECT count(*) FROM orders WHERE state IN ('RECEIVED','SUBMITTING','RETRY_WAIT','HELD')"
}

# Wait (10 s steps, at most $1 steps) until no order is open.
wait_until_settled() {
  local n
  for i in $(seq 1 "$1"); do
    n="$(open_orders)"
    [ "$n" = "0" ] && break
    [ $((i % 6)) = 1 ] && say "waiting: $n order(s) still open"
    sleep 10
  done
  say "open orders at the end: $(open_orders)"
}

save_circuit_events() {
  docker compose logs worker --no-log-prefix 2>/dev/null | grep -E '"msg":"circuit (open|half-open|closed)"' >"runs/$RUN_ID/circuit-events.jsonl" || true
  say "circuit transitions: $(wc -l <"runs/$RUN_ID/circuit-events.jsonl")"
}

# reconcile <report path>; sets RC to the reconciler's exit code.
reconcile() {
  set +e
  npm run -s reconcile -- --ledger "runs/$RUN_ID/ledger.jsonl" --db-url "$DATABASE_URL" --sim-url "$WAREHOUSE_URL" \
    --out "$1" | tee "runs/$RUN_ID/reconcile.txt"
  RC=${PIPESTATUS[0]}
  set -e
  say "reconciler exit code: $RC"
}
