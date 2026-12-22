#!/usr/bin/env bash
# Installs the token-alert hook into Copilot CLI's user hooks directory.
# Existing state/ and config.env are kept.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOOKS="${COPILOT_HOME:-$HOME/.copilot}/hooks"

mkdir -p "$HOOKS/token-alert"
cp "$ROOT/hook/token-alert.json" "$HOOKS/token-alert.json"
cp "$ROOT/hook/token-alert.sh" "$HOOKS/token-alert/token-alert.sh"
chmod +x "$HOOKS/token-alert/token-alert.sh"
echo "Installed the token-alert hook into $HOOKS"
