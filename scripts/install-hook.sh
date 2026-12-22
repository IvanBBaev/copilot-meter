#!/usr/bin/env bash
# Installs the token-alert hook into Copilot CLI's user hooks directory.
# Existing state/ and config.env are kept. The install itself lives in hook-lifecycle.js, shared
# with the CLI and the VS Code extension.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$ROOT/bin/cli.js" install-hook
