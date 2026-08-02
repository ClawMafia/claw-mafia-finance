#!/usr/bin/env bash
# Hermes-facing launcher for the claw-mafia-finance MCP server.
# Sources the SAME root .env that OpenClaw (run-local.sh) uses, so the Hermes
# trading profile shares OpenClaw's exact credentials and OPENCLAW_STATE_DIR
# (and therefore the same finance ledger). Single source of truth: the root .env.
set -euo pipefail

# Resolve paths relative to this script's own location so the launcher works
# regardless of where the repo is checked out.
#   this script:  $PKG/scripts/mcp-launch.sh   →  PKG = claw-mafia-finance
#   monorepo root: parent of PKG
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(dirname "$SCRIPT_DIR")"
ROOT="${CLAWMAFIA_ROOT:-$(dirname "$PKG_DIR")}"
ENV_FILE="${CLAWMAFIA_ENV_FILE:-$ROOT/.env}"

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

# stdout is the MCP JSON-RPC channel; the server sends all logs to stderr.
exec node "$PKG_DIR/dist/mcp-server.js"
