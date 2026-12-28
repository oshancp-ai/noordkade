#!/usr/bin/env bash
# Both certification runs side by side: share 0 on stack 1 and share 1 on stack 2 (see NK_STACK in
# common.sh). Each is a normal tools/run/cert.sh run; this script starts them together, samples the
# machine load, and reports both results.
#   tools/run/cert-pair.sh
# Writes docs/evidence/$EVIDENCE_PREFIX-<date>-* (default prefix: step-5-parallel) per share, and
# runs/<pair id>/{share0.log,share1.log,load.jsonl}. Exit 0 only if both runs exit 0. If one run
# fails, the other one finishes. Stack 2 is stopped at the end; its volumes are kept.
# Keep the lid open, AC connected, and the machine free of other heavy work.
# WARNING: empties the orders/outbox/keys tables of both stacks.
set -euo pipefail
cd "$(dirname "$0")/../.."
source tools/run/awake.sh
export EVIDENCE_PREFIX="${EVIDENCE_PREFIX:-step-5-parallel}"
PAIR="runs/cert-pair-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$PAIR"
say() { echo "[$(date +%T)] $*" | tee -a "$PAIR/pair.log"; }

PIDS=()
LOAD_PID=""
stop_all() {
  for p in "${PIDS[@]}" $LOAD_PID; do kill -TERM -- "-$p" 2>/dev/null || true; done
}
trap stop_all EXIT
trap 'exit 130' INT TERM

say "pair $PAIR: share 0 on stack 1, share 1 on stack 2"
NK_STACK=1 setsid tools/run/cert.sh 0 >"$PAIR/share0.log" 2>&1 &
PIDS+=($!)
NK_STACK=2 setsid tools/run/cert.sh 1 >"$PAIR/share1.log" 2>&1 &
PIDS+=($!)

# One line per sample: real time, load average (1 min), CPU % per container.
PAIR="$PAIR" setsid bash -c '
  while sleep 10; do
    cpu="$(docker stats --no-stream --format "\"{{.Name}}\":\"{{.CPUPerc}}\"" | grep "^\"noordkade" | paste -sd, -)"
    printf "{\"atReal\":\"%s\",\"load1\":%s,\"cpu\":{%s}}\n" "$(date -u +%FT%TZ)" "$(cut -d" " -f1 /proc/loadavg)" "$cpu"
  done >>"$PAIR/load.jsonl"' &
LOAD_PID=$!

RCS=()
for share in 0 1; do
  rc=0
  wait "${PIDS[$share]}" || rc=$?
  RCS+=("$rc")
  say "share $share: exit $rc; $(grep -h 'verdicts:' "$PAIR/share$share.log" | tail -1 || true)"
done
COMPOSE_PROJECT_NAME=noordkade2 docker compose stop >>"$PAIR/pair.log" 2>&1 || say "could not stop stack 2"
say "pair done: share 0 exit ${RCS[0]}, share 1 exit ${RCS[1]}"
[ "${RCS[0]}" = 0 ] && [ "${RCS[1]}" = 0 ]
