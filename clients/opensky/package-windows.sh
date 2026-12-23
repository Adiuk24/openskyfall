#!/bin/sh
# Make dist/OpenSkyfall-windows-x64.zip from a Windows x64 build.
# Usage: package-windows.sh [cargo-release-dir] [brain-exe]
#   [cargo-release-dir] = clients/target/release (on Windows) or target/x86_64-pc-windows-gnu/release (cross-built)
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; REL="${1:-$ROOT/clients/target/release}"
BRAIN="${2:-$ROOT/brain/dist/opensky-brain.exe}"
OUT="$ROOT/clients/opensky/dist"; STAGE="$OUT/OpenSkyfall"
rm -rf "$STAGE"; mkdir -p "$STAGE"
cp "$REL/opensky.exe" "$STAGE/OpenSkyfall.exe"; cp "$REL/opensky-windows.exe" "$BRAIN" "$STAGE/"
# the gnu-target build loads WebView2Loader.dll next to the exe; the MSVC build has it inside.
# cargo puts it in build/webview2-com-sys-<hash>/out (older) or build/webview2-com-sys/<hash>/out (newer).
for d in "$REL"/build/webview2-com-sys*/out/x64/WebView2Loader.dll "$REL"/build/webview2-com-sys*/*/out/x64/WebView2Loader.dll; do if [ -f "$d" ]; then cp "$d" "$STAGE/"; fi; done
[ -f "$STAGE/WebView2Loader.dll" ] || echo "WARNING: no WebView2Loader.dll in the zip; a gnu-target build will not start without it" >&2
cp "$ROOT/clients/opensky/PACKAGE-README.txt" "$STAGE/README.txt"
cp "$ROOT/LICENSE" "$STAGE/LICENSE.txt"
(cd "$OUT" && rm -f OpenSkyfall-windows-x64.zip && if command -v zip >/dev/null; then zip -qr OpenSkyfall-windows-x64.zip OpenSkyfall; else powershell.exe -NoProfile -Command "Compress-Archive -Path OpenSkyfall -DestinationPath OpenSkyfall-windows-x64.zip"; fi)
ls -l "$OUT/OpenSkyfall-windows-x64.zip"
