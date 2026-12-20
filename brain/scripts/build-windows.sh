#!/bin/sh
# Build the Windows brain: one file, brain/dist/opensky-brain.exe (cross-compiled; runs on Windows x64).
set -e
cd "$(dirname "$0")/.."
bun build --compile --minify --target=bun-windows-x64 src/main.ts --outfile dist/opensky-brain.exe
ls -l dist/opensky-brain.exe
