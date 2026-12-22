#!/usr/bin/env bash
# Installs the token-alert hook into Copilot CLI's user hooks directory.
# Existing state/ and config.env are kept.
set -euo pipefail

[ "$(uname)" = Darwin ] || { echo "The token-alert hook runs on macOS only." >&2; exit 1; }
for bin in /usr/bin/sqlite3 /usr/bin/osascript; do
  [ -x "$bin" ] || { echo "The token-alert hook needs $bin, which was not found." >&2; exit 1; }
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOOKS="${COPILOT_HOME:-$HOME/.copilot}/hooks"

mkdir -p "$HOOKS/token-alert"
# Script first, registration last, each through a temp file and a rename.
cp "$ROOT/hook/token-alert.sh" "$HOOKS/token-alert/token-alert.sh.$$"
chmod 755 "$HOOKS/token-alert/token-alert.sh.$$"
mv -f "$HOOKS/token-alert/token-alert.sh.$$" "$HOOKS/token-alert/token-alert.sh"
cp "$ROOT/hook/token-alert.json" "$HOOKS/token-alert.json.$$"
mv -f "$HOOKS/token-alert.json.$$" "$HOOKS/token-alert.json"
echo "Installed the token-alert hook into $HOOKS"
