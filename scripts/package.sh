#!/usr/bin/env bash
# Builds a .vsix without vsce: a VSIX is a zip with a content-types file, a manifest
# and the extension under extension/. Usage: scripts/package.sh [--install]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME=$(node -p "require('$ROOT/package.json').name")
VERSION=$(node -p "require('$ROOT/package.json').version")
PUBLISHER=$(node -p "require('$ROOT/package.json').publisher")
DISPLAY=$(node -p "require('$ROOT/package.json').displayName")
DESC=$(node -p "require('$ROOT/package.json').description")
ENGINE=$(node -p "require('$ROOT/package.json').engines.vscode")
OUT="$ROOT/dist/$NAME-$VERSION.vsix"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/extension" "$ROOT/dist"
cp "$ROOT/package.json" "$ROOT/extension.js" "$ROOT/db.js" "$ROOT/worker.js" "$ROOT/paths.js" "$ROOT/stats.js" "$ROOT/format.js" "$ROOT/status.js" "$ROOT/hook-state.js" "$ROOT/view.js" "$ROOT/usage.js" "$ROOT/history.js" "$ROOT/settings.js" "$ROOT/compare.js" "$ROOT/analytics.js" "$ROOT/session-view.js" "$ROOT/alerts.js" "$ROOT/export.js" "$ROOT/chat-budget.js" "$ROOT/hook-ask.js" "$ROOT/settings-migration.js" "$ROOT/onboarding.js" "$ROOT/quickpick.js" "$ROOT/hook-lifecycle.js" "$ROOT/owner-lock.js" "$ROOT/README.md" "$ROOT/CHANGELOG.md" "$ROOT/LICENSE" "$STAGE/extension/"
mkdir -p "$STAGE/extension/images" "$STAGE/extension/hook"
cp "$ROOT/images/icon.png" "$ROOT/images/icons.woff" "$STAGE/extension/images/"
cp "$ROOT/hook/token-alert.js" "$ROOT/hook/token-alert.json" "$ROOT/hook/token-alert.sh" "$STAGE/extension/hook/"

cat > "$STAGE/[Content_Types].xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".png" ContentType="image/png"/>
  <Default Extension=".sh" ContentType="text/plain"/>
  <Default Extension="" ContentType="text/plain"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
XML

cat > "$STAGE/extension.vsixmanifest" <<XML
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="$NAME" Version="$VERSION" Publisher="$PUBLISHER" />
    <DisplayName>$DISPLAY</DisplayName>
    <Description xml:space="preserve">$DESC</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$ENGINE" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
XML

rm -f "$OUT"
(cd "$STAGE" && zip -qrX "$OUT" "[Content_Types].xml" extension.vsixmanifest extension)
echo "Built $OUT"

if [ "${1:-}" = "--install" ]; then
  code --install-extension "$OUT" --force
fi
