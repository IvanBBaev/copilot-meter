#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
# Installs the token-alert hook into Copilot CLI's user hooks directory (macOS, Linux).
# Existing state/ and config.env are kept. The install itself is hook-lifecycle.js, shared with the
# CLI and the VS Code extension. Arguments go to `copilot-meter install-hook`
# (--runtime <path>, --shell). On Windows run: node bin\cli.js install-hook
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# The installer needs Node 18 or later to run; the hook itself needs node:sqlite (Node >= 22.13 or
# VS Code's Electron), which the installer finds on its own. An old node on PATH is skipped in favour
# of VS Code's Electron.
runner=()
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "${major:-0}" -ge 18 ]; then runner=(node); fi
fi
if [ ${#runner[@]} -eq 0 ]; then
  for helper in \
    "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)" \
    "$HOME/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)" \
    /usr/share/code/code /usr/lib/code/code /opt/visual-studio-code/code /snap/code/current/usr/share/code/code; do
    if [ -x "$helper" ]; then runner=(env ELECTRON_RUN_AS_NODE=1 "$helper"); break; fi
  done
fi
if [ ${#runner[@]} -eq 0 ]; then
  echo "Installing the hook needs Node.js 18 or later (the hook itself: 22.13 or later) or VS Code." >&2
  exit 1
fi

exec "${runner[@]}" "$ROOT/bin/cli.js" install-hook "$@"
