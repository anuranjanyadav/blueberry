#!/usr/bin/env bash
# Build Blueberry.app (Apple Silicon) with the bundled Ollama runtime + model, and wrap it in a .dmg.
#
# Prereqs (once): nvm use; CXXFLAGS="-DFMT_CONSTEVAL=" npm install; scripts/blueberry/fetch-ollama.sh
# Output:         ../dist/Blueberry-<version>-arm64.dmg
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
VERSION="$(node -p "require('./product.json').blueberryVersion")"
APP="$ROOT/../VSCode-darwin-arm64/Blueberry.app"
DIST="$ROOT/../dist"
DMG="$DIST/Blueberry-$VERSION-arm64.dmg"

[ -x .build/ollama/ollama ] && [ -d .build/ollama/models/manifests ] || { echo "Run scripts/blueberry/fetch-ollama.sh first"; exit 1; }

echo "==> Building UI + app ($VERSION)"
npm run buildreact
NODE_OPTIONS="--max-old-space-size=6144" npx gulp vscode-darwin-arm64

echo "==> Bundling Ollama runtime + model"
rm -rf "$APP/Contents/Resources/ollama"
cp -R .build/ollama "$APP/Contents/Resources/ollama"

echo "==> Ad-hoc signing (no Apple Developer ID; users open it with right-click > Open the first time)"
codesign --force --deep --sign - "$APP"

echo "==> Creating $DMG"
mkdir -p "$DIST"
STAGE="$(mktemp -d)"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
rm -f "$DMG"
hdiutil create -volname "Blueberry" -srcfolder "$STAGE" -ov -format UDZO "$DMG" >/dev/null
rm -rf "$STAGE"
du -sh "$APP" "$DMG"
