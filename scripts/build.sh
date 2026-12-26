#!/usr/bin/env bash
# Packages the extension for the Chrome Web Store / manual installation.
# Only what the extension needs at runtime goes in: the manifest, the icons
# and src/. Tests, tooling, store assets and node_modules stay out.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="$(node -p "require('./manifest.json').version")"
ARCHIVE="velocity-player-v${VERSION}.zip"

rm -f "$ARCHIVE"
zip -r -q "$ARCHIVE" manifest.json icons src -x "*.DS_Store"

echo "Created $ARCHIVE ($(unzip -l "$ARCHIVE" | tail -1 | awk '{print $2}') files, $(du -h "$ARCHIVE" | cut -f1 | tr -d ' '))"
