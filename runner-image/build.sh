#!/bin/bash
# Build the runner snapshot: a throwaway droplet runs setup.sh, powers off, is snapshotted, then destroyed.
# Usage: runner-image/build.sh [ssh-key-id]   (needs doctl logged in). Prints the snapshot id for RUNNER_IMAGE.
set -euo pipefail
cd "$(dirname "$0")"
region=${RUNNER_REGION:-atl1}; size=${RUNNER_SIZE:-s5-8vcpu-16gb-50gb}; key=${1:?ssh key id}
name="cronkick-runner-build-$(date +%Y%m%d%H%M)"
# One user-data file: write the agent and its unit, then run setup.
ud=$(mktemp)
{
  echo '#!/bin/bash'
  echo "cat > /root/cronkick-agent <<'AGENT'"; cat agent.sh; echo 'AGENT'
  echo "cat > /root/cronkick-agent.service <<'UNIT'"; cat cronkick-agent.service; echo 'UNIT'
  echo "export DOCKER_MIRROR='${DOCKER_MIRROR:-}'"
  tail -n +2 setup.sh
} > "$ud"
id=$(doctl compute droplet create "$name" --region "$region" --size "$size" --image ubuntu-24-04-x64 --ssh-keys "$key" \
  --tag-name cronkick-runner-build --user-data-file "$ud" --wait --format ID --no-header)
trap 'doctl compute droplet delete "$id" --force >/dev/null 2>&1 || true' EXIT
echo "builder $id: waiting for setup to finish and power off" >&2
for _ in $(seq 1 120); do
  [ "$(doctl compute droplet get "$id" --format Status --no-header)" = off ] && break
  sleep 10
done
[ "$(doctl compute droplet get "$id" --format Status --no-header)" = off ] || { echo 'setup did not finish in 20 min' >&2; exit 1; }
doctl compute droplet-action snapshot "$id" --snapshot-name "${name/build/image}" --wait >/dev/null
doctl compute snapshot list --resource droplet --format ID,Name --no-header | awk -v n="${name/build/image}" '$2 == n {print $1}'
