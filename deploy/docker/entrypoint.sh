#!/usr/bin/env bash
set -euo pipefail

CLI_ENTRY="/app/apps/cli/src/index.ts"

# Settings work under both names. The new one wins, and an empty one counts as not set.
setting() {
  local new="DEEPFACTORY_$1" old="SPECFOUNDRY_$1"
  echo "${!new:-${!old:-}}"
}

if [[ $# -gt 0 ]]; then
  case "$1" in
    validate|inspect|run|agent|benchmark|task|factory|blueprint|library|inbox|remote|send|follow|approve|revise|reply|stop|list|open|api|gate|runs|scores|trigger|runners|secrets|admin-key|serve|doctor|setup|docs|help|--help|-h|--version|--licenses)
      exec "$CLI_ENTRY" "$@"
      ;;
    *)
      exec "$@"
      ;;
  esac
fi

FACTORY_DIR="$(setting FACTORY_DIR)"
FACTORY_DIR="${FACTORY_DIR:-/factory}"
if [[ ! -f "${FACTORY_DIR}/factory.yaml" ]]; then
  if [[ -f "/app/factory/factory.yaml" ]]; then
    FACTORY_DIR="/app/factory"
  else
    FACTORY_DIR="/app/examples/sample-factory"
  fi
fi

RUNTIME_FILE="$(setting RUNTIME)"
RUNTIME_FILE="${RUNTIME_FILE:-/app/examples/runtime.docker-compose.yaml}"

ARGS=(
  serve
  "$FACTORY_DIR"
  --runtime "$RUNTIME_FILE"
  --web-dir /app/apps/web/out
)

SANDBOX="$(setting SANDBOX)"
if [[ -n "$SANDBOX" ]]; then
  ARGS+=(--sandbox "$SANDBOX")
fi

HARNESS="$(setting HARNESS)"
if [[ -n "$HARNESS" ]]; then
  ARGS+=(--harness "$HARNESS")
fi

exec "$CLI_ENTRY" "${ARGS[@]}"
