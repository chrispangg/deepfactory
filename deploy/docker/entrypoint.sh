#!/usr/bin/env bash
set -euo pipefail

CLI_ENTRY="/app/apps/cli/src/index.ts"

if [[ $# -gt 0 ]]; then
  case "$1" in
    validate|inspect|run|agent|benchmark|task|remote|send|follow|approve|revise|reply|stop|list|open|gate|runs|scores|trigger|runners|admin-key|serve|doctor|help|--help|-h|--version|--licenses)
      exec "$CLI_ENTRY" "$@"
      ;;
    *)
      exec "$@"
      ;;
  esac
fi

FACTORY_DIR="${SPECFOUNDRY_FACTORY_DIR:-/factory}"
if [[ ! -f "${FACTORY_DIR}/factory.yaml" ]]; then
  FACTORY_DIR="/app/examples/sample-factory"
fi

RUNTIME_FILE="${SPECFOUNDRY_RUNTIME:-/app/examples/runtime.docker-compose.yaml}"

ARGS=(
  serve
  "$FACTORY_DIR"
  --runtime "$RUNTIME_FILE"
  --web-dir /app/apps/web/out
)

if [[ -n "${SPECFOUNDRY_SANDBOX:-}" ]]; then
  ARGS+=(--sandbox "$SPECFOUNDRY_SANDBOX")
fi

if [[ -n "${SPECFOUNDRY_HARNESS:-}" ]]; then
  ARGS+=(--harness "$SPECFOUNDRY_HARNESS")
fi

exec "$CLI_ENTRY" "${ARGS[@]}"
