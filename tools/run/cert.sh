#!/usr/bin/env bash
# Certification run (Step 5 done-check, gate 1): the full two-day quarter end on the
# `certification` schedule (about 140 real minutes; day 2 16:00-17:30 in REAL TIME), with the
# 20-minute warehouse outage at 16:40 (A1), the customer-service actor, the scripted on-call
# (RUNBOOK.md: page -> lookup -> replay -> drain) and a relay worker killed mid-call at 16:20.
#   tools/run/cert.sh <share 0|1>
# Writes docs/evidence/step-5-<date>-{reconcile,summary}-share<N>.json, detection-share<N>.{json,md},
# alerts/oncall-share<N>.jsonl and worker-kill-share<N>.json. Exit code = the reconciler's.
# NK_STACK=2 runs it on the second stack; EVIDENCE_PREFIX (default step-5) names the evidence files.
# Both shares side by side: tools/run/cert-pair.sh.
# Keep the lid open and AC connected: a suspend breaks the shared clock (the watchdog aborts).
# WARNING: empties the orders/outbox/keys tables of the chosen stack's Postgres.
set -euo pipefail
cd "$(dirname "$0")/../.."
source tools/run/awake.sh
SHARE="${1:?usage: tools/run/cert.sh <share 0|1>}"
export RUN_ID="step5-cert-share${SHARE}-$(date +%Y%m%d-%H%M%S)"
export RUN_SCHEDULE=certification
export WAREHOUSE_TIMEOUT_RECORDED_SHARE="$SHARE"
unset WAREHOUSE_OUTAGE_MINUTES WAREHOUSE_OUTAGE_START # defaults: day 2 16:40, 20 minutes (A1)
export LOG_LEVEL="${LOG_LEVEL:-info}"
source tools/run/common.sh
EVIDENCE_PREFIX="${EVIDENCE_PREFIX:-step-5}"
KILL_AT=2026-12-31T16:20:00+01:00
TAG="share$SHARE"

say "run $RUN_ID: schedule=$RUN_SCHEDULE stack=$NK_STACK share=$SHARE outage=16:40 for 20 min; worker kill at $KILL_AT"
start_stack warehouse-sim intake worker prometheus alertmanager alertsink grafana
start_watchdog
start_csactor
start_oncall
start_kill_worker "$KILL_AT"
say "load generator started (full plan)"
run_loadgen
say "load generator finished: $(tail -1 "runs/$RUN_ID/loadgen.log")"
set +e
wait "$KW_PID"
say "worker kill exit code: $? ($(tail -1 "runs/$RUN_ID/kill-worker.log"))"
set -e
wait_until_settled 360
stop_group "$CS_PID"
stop_group "$OC_PID"
save_circuit_events

reconcile "$OUT/$EVIDENCE_PREFIX-$DAY-reconcile-$TAG.json"
npm run -s run:summary -- --run-id "$RUN_ID" --out "$OUT/$EVIDENCE_PREFIX-$DAY-summary-$TAG.json" >/dev/null
say "summary written to $OUT/$EVIDENCE_PREFIX-$DAY-summary-$TAG.json"
set +e
npm run -s run:detection -- --run-id "$RUN_ID" --prometheus-url "$PROM_URL" --out "$OUT/$EVIDENCE_PREFIX-$DAY-detection-$TAG" | tee -a "$LOG"
DRC=${PIPESTATUS[0]}
set -e
for f in alerts oncall; do cp "runs/$RUN_ID/$f.jsonl" "$OUT/$EVIDENCE_PREFIX-$DAY-$f-$TAG.jsonl" 2>/dev/null || say "no $f.jsonl"; done
cp "runs/$RUN_ID/worker-kill.json" "$OUT/$EVIDENCE_PREFIX-$DAY-worker-kill-$TAG.json" 2>/dev/null || say "no worker-kill.json"
say "reconciler exit code: $RC; detection exit code: $DRC"
exit "$RC"
