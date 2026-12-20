#!/bin/sh
# Build OpenSkyfall.app and FixtureApp.app into app/build/ (Command Line Tools, no Xcode).
#
#   scripts/build-app.sh                  release build, ad-hoc signature
#   OPENSKY_CONFIG=debug scripts/build-app.sh debug build (faster, smaller disk use)
#   OPENSKY_SIGN_ID="Developer ID Application: Name (TEAMID)" scripts/build-app.sh
#                                      Developer ID signature with hardened runtime
#                                      and a secure timestamp (ready to notarize)
#   OPENSKY_LOCAL_SIGN=1 scripts/build-app.sh
#                                      stable self-signed identity from
#                                      local-identity.sh, so macOS keeps the app's
#                                      privacy permissions across rebuilds (this Mac only)
#   OPENSKY_BRAIN_BIN=/path/opensky-brain scripts/build-app.sh
#                                      copy that brain into OpenSkyfall.app/Contents/MacOS
#                                      (default: ../brain/dist/opensky-brain if it exists;
#                                      otherwise the app finds it at run time, see BrainLaunch)
#
# Notarization is a separate, manual step (xcrun notarytool); this script never
# uploads anything.
set -eu
cd "$(dirname "$0")/.."

CONFIG="${OPENSKY_CONFIG:-release}"
SIGN_ID="${OPENSKY_SIGN_ID:-}"
OUT="build"
# A secure timestamp needs a certificate Apple's timestamp server accepts; a local one has none.
TIMESTAMP="--timestamp"
SIGN_KC=""
# The user's keychain search list, one path per line, without the quotes
# `security list-keychains` prints around each.
keychains() { security list-keychains -d user | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//'; }
# Set the search list to the paths on stdin, each one argument (never eval).
set_keychains() {
  set --
  while IFS= read -r kc; do
    [ -n "$kc" ] && set -- "$@" "$kc"
  done
  security list-keychains -d user -s "$@"
}
if [ -z "$SIGN_ID" ] && [ "${OPENSKY_LOCAL_SIGN:-0}" = 1 ]; then
  # Read before local-identity.sh: creating its keychain adds it to the list.
  OLD_KCS="$(keychains)"
  trap 'printf "%s\n" "$OLD_KCS" | set_keychains' EXIT
  SIGN_ID="$(scripts/local-identity.sh)"
  TIMESTAMP="--timestamp=none"
  SIGN_KC="$HOME/Library/Keychains/opensky-signing.keychain-db"
  # codesign only finds identities on the user's keychain search list, so add
  # the signing keychain while this script runs; the trap puts the list back.
  printf '%s\n%s\n' "$OLD_KCS" "$SIGN_KC" | set_keychains
fi

sign() {
  if [ -n "$SIGN_KC" ]; then codesign --keychain "$SIGN_KC" "$@"; else codesign "$@"; fi
}

echo "==> swift build -c $CONFIG (OpenSkyApp, FixtureApp, opensky-client)"
swift build -c "$CONFIG" --product OpenSkyApp
swift build -c "$CONFIG" --product FixtureApp
swift build -c "$CONFIG" --product opensky-client
BIN="$(swift build -c "$CONFIG" --show-bin-path)"

make_app() {
  name="$1"; exe="$2"; plist="$3"; ents="$4"; icon="${5:-}"
  app="$OUT/$name.app"
  rm -rf "$app"
  mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
  cp "$BIN/$exe" "$app/Contents/MacOS/$name"
  cp "$plist" "$app/Contents/Info.plist"
  if [ -n "$icon" ]; then
    cp "$icon" "$app/Contents/Resources/$(basename "$icon")"
  fi
  if [ "$name" = OpenSkyfall ]; then
    brain="${OPENSKY_BRAIN_BIN:-../brain/dist/opensky-brain}"
    if [ -x "$brain" ]; then
      cp "$brain" "$app/Contents/MacOS/opensky-brain"
      if [ -n "$SIGN_ID" ]; then sign --force --options runtime "$TIMESTAMP" --sign "$SIGN_ID" "$app/Contents/MacOS/opensky-brain"
      else codesign --force --options runtime --sign - "$app/Contents/MacOS/opensky-brain"; fi
    fi
  fi
  printf 'APPL????' > "$app/Contents/PkgInfo"
  if [ -n "$SIGN_ID" ]; then
    sign --force --options runtime "$TIMESTAMP" --entitlements "$ents" --sign "$SIGN_ID" "$app"
  else
    codesign --force --options runtime --entitlements "$ents" --sign - "$app"
  fi
  codesign --verify --strict "$app"
  echo "    built $app ($(codesign -dv "$app" 2>&1 | grep -E '^(Identifier|Signature)' | tr '\n' ' '))"
}

mkdir -p "$OUT"
make_app "OpenSkyfall" OpenSkyApp Resources/OpenSky-Info.plist Resources/OpenSky.entitlements Resources/AppIcon.icns
make_app "FixtureApp" FixtureApp Resources/FixtureApp-Info.plist Resources/FixtureApp.entitlements
# Headless client next to the apps, same signature.
cp "$BIN/opensky-client" "$OUT/opensky-client"
if [ -n "$SIGN_ID" ]; then
  sign --force --options runtime "$TIMESTAMP" --sign "$SIGN_ID" "$OUT/opensky-client"
else
  codesign --force --options runtime --sign - "$OUT/opensky-client"
fi

plutil -lint "$OUT/OpenSkyfall.app/Contents/Info.plist" "$OUT/FixtureApp.app/Contents/Info.plist" >/dev/null
echo "==> done: $OUT/OpenSkyfall.app $OUT/FixtureApp.app $OUT/opensky-client"
if [ -z "$SIGN_ID" ]; then
  echo "    ad-hoc signed; set OPENSKY_SIGN_ID to sign with a Developer ID (then notarize with xcrun notarytool)"
  echo "    rebuilding drops macOS permissions; OPENSKY_LOCAL_SIGN=1 (make app-stable) keeps them"
fi
