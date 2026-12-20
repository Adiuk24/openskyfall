#!/bin/bash
# Build the Goose computer-use helper: macOS arm64 -> build/cu-goose, Windows x64 -> build/cu-goose.exe.
#   bash native/cu-goose/build.sh [mac|win]   (default: both; win = clang-cl or zig cross-compile)
# Pinned compiler: Goose v2026.6 (runtime 7dae532b125a), Apache-2.0. Set GOOSE=/path/to/goose. OUT=dir overrides ./build.
# A different compiler version is refused; CU_ALLOW_GOOSE_MISMATCH=1 overrides deliberately.
set -euo pipefail
cd "$(dirname "$0")"
GOOSE="${GOOSE:-goose}"
WANT="goose v2026.6 (runtime 7dae532b125a)"
GOT="$("$GOOSE" --version 2>&1 || true)"
if [ "$GOT" != "$WANT" ]; then
  if [ "${CU_ALLOW_GOOSE_MISMATCH:-0}" = "1" ]; then
    echo "warning: pinned $WANT, got $GOT; building anyway (CU_ALLOW_GOOSE_MISMATCH=1)" >&2
  else
    echo "error: need $WANT, got $GOT (set CU_ALLOW_GOOSE_MISMATCH=1 to override)" >&2
    exit 1
  fi
fi
OUT="${OUT:-build}"; mkdir -p "$OUT"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
"$GOOSE" --standalone -O2 --stack-reserve 64M -o "$T/cu_goose.c" cu_goose.goose
WHAT="${1:-both}"
if [ "$WHAT" = both ] || [ "$WHAT" = mac ]; then
  clang -O2 -DNDEBUG -arch "${ARCH:-arm64}" "$T/cu_goose.c" -lm -lpthread -o "$OUT/cu-goose"
  echo "built $OUT/cu-goose"
  if [ "$(uname -m)" = "${ARCH:-arm64}" ]; then "$OUT/cu-goose" --self-test; fi
fi
if [ "$WHAT" = both ] || [ "$WHAT" = win ]; then
  WT="$T"; WOUT="$OUT"
  export MSYS2_ARG_CONV_EXCL='*'; case "$(uname -s)" in MINGW*|MSYS*) WT="$(cygpath -m "$T")"; WOUT="$(cygpath -m "$(cd "$OUT" && pwd)")";; esac   # Git Bash turns /O2 and /Fe: into paths otherwise
  if command -v clang-cl >/dev/null; then clang-cl /O2 /DNDEBUG "$WT/cu_goose.c" /Fe:"$WOUT/cu-goose.exe"
  else zig cc -target x86_64-windows-gnu -O2 -DNDEBUG "$WT/cu_goose.c" -lm -o "$WOUT/cu-goose.exe"; fi
  echo "built $OUT/cu-goose.exe"
fi
