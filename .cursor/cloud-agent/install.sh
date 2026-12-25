#!/usr/bin/env bash
# Installs everything the tests need on a Cursor cloud agent (Ubuntu 24.04, x64). The environment's
# install script runs it for every build. On a running agent, run it again after changing
# dependencies or deploy/sandbox. Don't put secrets here: every agent starts from the result.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# Raise both together, and BUN_VERSION in origin.ci.ts. The checksum is in SHASUMS256.txt on the Bun release.
BUN_VERSION=1.5.0
BUN_SHA256=a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e

step() { echo "==> [${SECONDS}s] $*"; }

step "System packages"
packages=(docker.io docker-buildx docker-compose-v2 iptables postgresql-16 unzip)
if ! dpkg-query -W "${packages[@]}" >/dev/null 2>&1; then
  sudo apt-get update -q
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends "${packages[@]}"
fi

# The machine already has iptables-legacy rules that drop forwarded traffic. Docker has to add its
# own rules to the same set, or containers on networks other than the default one can't reach anything.
for name in iptables ip6tables; do
  sudo update-alternatives --set "$name" "/usr/sbin/$name-legacy"
done

step "Bun $BUN_VERSION"
if [ "$(bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
  tmp=$(mktemp -d)
  curl -fsSL --retry 3 -o "$tmp/bun.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip"
  echo "$BUN_SHA256  $tmp/bun.zip" | sha256sum --check --quiet
  unzip -q "$tmp/bun.zip" -d "$tmp"
  sudo install -m 755 "$tmp/bun-linux-x64/bun" /usr/local/bin/bun
  sudo ln -sf bun /usr/local/bin/bunx
  rm -rf "$tmp"
fi

step "Packages from bun.lock"
bun install --frozen-lockfile

step "Playwright's Chromium"
(cd apps/web && bunx playwright install --with-deps chromium)

step "Docker and PostgreSQL"
# The socket belongs to the agent's own group, so docker works without sudo or a new login.
sudo mkdir -p /etc/docker
printf '{ "group": "%s" }\n' "$(id -gn)" | sudo tee /etc/docker/daemon.json >/dev/null
# Installed outside the checkout so that it also works on branches that don't have this folder.
sudo install -m 755 .cursor/cloud-agent/services.sh /usr/local/bin/specfoundry-services
docker_was_running=$(pidof dockerd || true)
postgres_was_running=$(pidof postgres || true)
specfoundry-services

sudo -u postgres psql -qv ON_ERROR_STOP=1 <<'SQL'
SELECT 'CREATE ROLE specfoundry' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'specfoundry') \gexec
ALTER ROLE specfoundry LOGIN CREATEDB PASSWORD 'specfoundry';
-- Lets the tests drop a database that autovacuum is working in.
GRANT pg_signal_backend TO specfoundry;
SELECT 'CREATE DATABASE specfoundry OWNER specfoundry' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'specfoundry') \gexec
SQL

step "Sandbox image"
bun run sandbox:build

step "Docker networks"
# Each network a sandbox gets needs its own firewall rules, so Docker's default network can work when these don't.
image=$(docker images -q --filter 'reference=*-agents' | head -n 1)
remove_check() { docker rm -f network-check; docker network rm network-check; } >/dev/null 2>&1
remove_check || true
docker network create network-check >/dev/null
docker run -d --name network-check --network network-check "$image" \
  node -e 'require("http").createServer((_, res) => res.end()).listen(8080)' >/dev/null
network_works=true
docker run --rm --network network-check "$image" curl -fsS --fail-early --connect-timeout 5 --retry 3 --retry-connrefused \
  http://network-check:8080 https://registry.npmjs.org >/dev/null || network_works=
remove_check
if [ -z "$network_works" ]; then
  echo "ERROR: containers on their own Docker network can't reach each other or the internet. Check the iptables rules." >&2
  exit 1
fi

# A build saves only the disk, so stop what this script started to leave clean data files. The
# variables go too, so that the file appears on a new agent only once its services are ready.
if [ -z "$docker_was_running" ]; then
  rm -f "$HOME/.specfoundry-services.env"
  sudo pkill -x dockerd
  while pidof dockerd >/dev/null; do sleep 0.2; done
fi
[ -n "$postgres_was_running" ] || sudo pg_ctlcluster 16 main stop
step "Done"
