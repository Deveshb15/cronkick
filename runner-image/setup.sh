#!/bin/bash
# Runs once on the image builder droplet (build.sh passes it as user data). Not enabled at boot: cloud-init on each pool
# droplet starts the agent after writing its secret.
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl git jq unzip zip zstd build-essential python3 python3-pip python3-venv pkg-config
curl -fsSL https://get.docker.com | sh
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs

# The runner user, like GitHub's hosted runners: passwordless sudo and Docker.
useradd -m -s /bin/bash runner
usermod -aG docker runner
echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner && chmod 440 /etc/sudoers.d/runner

# Latest runner release. JIT runners don't self-update mid-job; the image is rebuilt to pick up new versions.
v=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | jq -r .tag_name | tr -d v)
mkdir -p /home/runner/actions-runner && cd /home/runner/actions-runner
curl -fsSL "https://github.com/actions/runner/releases/download/v$v/actions-runner-linux-x64-$v.tar.gz" | tar xz
./bin/installdependencies.sh
chown -R runner:runner /home/runner

# Optional Docker pull-through mirror on the runners VPC (see deploy/README.md). Set at build time.
if [ -n "${DOCKER_MIRROR:-}" ]; then echo "{\"registry-mirrors\":[\"$DOCKER_MIRROR\"]}" > /etc/docker/daemon.json; fi

install -m 755 /root/cronkick-agent /usr/local/bin/cronkick-agent
install -m 644 /root/cronkick-agent.service /etc/systemd/system/cronkick-agent.service
systemctl daemon-reload
# Fresh state for every droplet made from the snapshot.
cloud-init clean --logs
touch /var/lib/cronkick-image-ready
poweroff
