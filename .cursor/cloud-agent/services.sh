#!/usr/bin/env bash
# Starts PostgreSQL and Docker on a Cursor cloud agent. install.sh installs it as
# `specfoundry-services`, which the environment's start script runs. Safe to run again.
#
# It writes the variables that turn on the PostgreSQL and Docker tests to a file, and leaves out the
# ones whose service isn't running. It never fails, so an agent still starts without Docker.
set -uo pipefail

ENV_FILE="$HOME/.specfoundry-services.env"
POSTGRES_URL="postgres://specfoundry:specfoundry@127.0.0.1:5432/specfoundry"
DOCKER_LOG=/var/log/docker.log

rm -f "$ENV_FILE"

warn() { echo "WARNING: $*" >&2; }

wait_for() {
  for _ in {1..150}; do
    "$@" >/dev/null 2>&1 && return 0
    sleep 0.2
  done
  return 1
}

if ! pg_isready -q -h 127.0.0.1; then sudo pg_ctlcluster 16 main start; fi
if ! pidof dockerd >/dev/null; then
  # A pid file saved with the disk could name another process on this machine, and stop Docker from starting.
  sudo rm -f /var/run/docker.pid
  # Ubuntu's package has no init script, so `service docker start` doesn't work without systemd.
  sudo sh -c "setsid dockerd >$DOCKER_LOG 2>&1 </dev/null &"
fi

env="unset DEEPFACTORY_TEST_POSTGRES_URL DEEPFACTORY_TEST_DOCKER_IMAGE"

if wait_for pg_isready -q -h 127.0.0.1; then
  echo "PostgreSQL is ready."
  env+=$'\n'"export DEEPFACTORY_TEST_POSTGRES_URL=$POSTGRES_URL"
else
  warn "PostgreSQL didn't start, so its tests will be skipped. See /var/log/postgresql/."
fi

if wait_for docker info; then
  # Newest first, so this follows the tag after a rebuild.
  image=$(docker images --filter 'reference=*-agents' --format '{{.Repository}}:{{.Tag}}' | head -n 1)
  if [ -n "$image" ]; then
    echo "Docker is ready, with $image."
    env+=$'\n'"export DEEPFACTORY_TEST_DOCKER_IMAGE=$image"
  else
    warn "Docker is ready but has no sandbox image, so its tests will be skipped. Run: bun run sandbox:build"
  fi
else
  warn "Docker didn't start, so its tests will be skipped. See $DOCKER_LOG."
fi

echo "$env" > "$ENV_FILE"
