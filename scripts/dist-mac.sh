#!/bin/sh
set -eu
# electron-builder notarizes and staples the app before creating the update ZIP.
export APPLE_KEYCHAIN_PROFILE="${APPLE_KEYCHAIN_PROFILE:-${NOTARYTOOL_PROFILE:?Set APPLE_KEYCHAIN_PROFILE to your notarytool keychain profile}}"
npm run build
# Regenerate the third-party notices from what this build bundles.
npm run licenses
electron-builder --mac --arm64 --x64 --publish never
version=$(node -p 'require("./package.json").version')
for arch in arm64 x64; do
  dmg="release/Codeboard-$version-$arch.dmg"
  xcrun notarytool submit "$dmg" --keychain-profile "$APPLE_KEYCHAIN_PROFILE" --wait
  xcrun stapler staple "$dmg"
  xcrun stapler validate "$dmg"
  # Versionless copy so README links to releases/latest/download/Codeboard-<arch>.dmg keep working.
  cp "$dmg" "release/Codeboard-$arch.dmg"
done
