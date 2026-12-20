#!/bin/sh
set -eu

# Run from any working directory; paths are relative to this script's repo.
REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
OUT=${1:-audio-scope/analyzer.wasm}

# Relative output paths are resolved from the repo root.
case "$OUT" in
  /*) ;;
  *) OUT="$REPO_ROOT/$OUT" ;;
esac

mkdir -p "$(dirname -- "$OUT")"

clang --target=wasm32 -O2 -nostdlib \
  -Wl,--no-entry \
  -Wl,--export=get_input_ptr \
  -Wl,--export=get_input_capacity \
  -Wl,--export=analyze \
  -Wl,--export=get_rms \
  -Wl,--export=get_peak \
  -Wl,--export=get_dominant_hz \
  -Wl,--export=get_centroid_hz \
  -Wl,--export=get_spectrum_ptr \
  -Wl,--export=get_spectrum_len \
  -Wl,--initial-memory=262144 \
  -o "$OUT" "$REPO_ROOT/audio-scope/analyzer.c"

test -s "$OUT"
printf 'Wasm build completed: %s (%s bytes)\n' "$OUT" "$(wc -c < "$OUT" | tr -d ' ')"
