#!/usr/bin/env bash
# Rebuilds the single-file deepfactory CLI and atomically installs it into this skill's gitignored bin/.
# Usage: rebuild-cli.sh [repo-root]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "$HERE/.." && pwd)"
REPO="${1:-${DEEPFACTORY_REPO:-$(cd "$SKILL_DIR/../../.." && pwd)}}"
cd "$REPO"

LOG="${DEEPFACTORY_CLI_REBUILD_LOG:-${TMPDIR:-/tmp}/deepfactory-cli-rebuild.log}"
mkdir -p "$(dirname "$LOG")" "$SKILL_DIR/bin"

{
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] rebuild in $REPO at $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  command -v bun >/dev/null || { echo "bun is not on PATH"; exit 1; }
  if [[ ! -d node_modules ]]; then
    echo "installing dependencies (node_modules missing)"
    bun install --frozen-lockfile
  fi
  # build:cli checks that apps/web/out matches apps/web/.next licenses; build web if absent or stale.
  if [[ ! -f apps/web/out/index.html ]]; then
    echo "building web app"
    bun run build:web
  fi
  if ! bun run build:cli; then
    echo "build:cli failed; rebuilding web app then retrying CLI"
    bun run build:web
    bun run build:cli
  fi
  cp dist/deepfactory "$SKILL_DIR/bin/deepfactory.new"
  chmod 755 "$SKILL_DIR/bin/deepfactory.new"
  mv "$SKILL_DIR/bin/deepfactory.new" "$SKILL_DIR/bin/deepfactory"
  echo "installed $(du -h "$SKILL_DIR/bin/deepfactory" | cut -f1) sha256=$(sha256sum "$SKILL_DIR/bin/deepfactory" | cut -c1-16)"
} >"$LOG" 2>&1 || {
  cat "$LOG" >&2
  exit 1
}
tail -n 2 "$LOG"
