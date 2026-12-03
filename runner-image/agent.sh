#!/bin/bash
# Cronkick runner agent. Started by cloud-init with /etc/cronkick-runner.env (worker URL and this droplet's secret).
# Asks for a one-job runner config, runs that one job, reports, powers off. The worker destroys the droplet.
set -u
. /etc/cronkick-runner.env
resp=$(mktemp)
post() {
  local data=${2:-'{}'}
  curl -sS -m 20 -o "$resp" -w '%{http_code}' -X POST -H "authorization: Bearer $CRONKICK_SECRET" \
    -H 'content-type: application/json' --data "$data" "$CRONKICK_URL/runners/agent/$1" || echo 000
}

# The cronkick/cache action reads this (same worker, same secret, scoped to this job's repo by the worker).
install -o runner -g runner -m 600 /dev/null /home/runner/.cronkick
printf 'CRONKICK_URL=%s\nCRONKICK_SECRET=%s\n' "$CRONKICK_URL" "$CRONKICK_SECRET" > /home/runner/.cronkick

while :; do
  case $(post work) in
    200) break ;;
    # 409: our runner config was already handed out but the reply never arrived; a fresh droplet replaces this one.
    401|409|410) post done >/dev/null; poweroff; exit 0 ;;
  esac
  sleep 2
done
jit=$(jq -r .jitconfig "$resp")

# Heartbeat: CPU %, top processes and remote ports, for the worker's limit and mining checks.
( while sleep 30; do
    cpu=$(top -bn2 -d1 | awk '/^%Cpu/ {v = 100 - $8} END {print int(v)}')
    procs=$(ps -eo comm --sort=-%cpu --no-headers | head -10 | jq -R . | jq -sc .)
    ports=$(ss -Htn state established | awk '{n = split($4, a, ":"); print a[n]}' | sort -un | head -200 | jq -R 'tonumber? // empty' | jq -sc .)
    post heartbeat "{\"cpu\":${cpu:-0},\"procs\":$procs,\"ports\":$ports}" >/dev/null
  done ) &
hb=$!

sudo -u runner -H bash -c "cd /home/runner/actions-runner && ./run.sh --jitconfig '$jit'"
kill $hb
post done >/dev/null
poweroff
