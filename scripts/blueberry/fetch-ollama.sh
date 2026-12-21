#!/usr/bin/env bash
# Stage Blueberry's private AI runtime into .build/ollama:
#   .build/ollama/ollama, llama-server, *.dylib   (Apple Silicon only)
#   .build/ollama/models/                          (the bundled models)
#   .build/ollama/licenses/                        (Ollama + llama.cpp + model licenses)
#
# Usage: scripts/blueberry/fetch-ollama.sh [chat-model]   (default: qwen2.5-coder:1.5b)
# The embedding model for @codebase search is always added too. Its name must match
# CODEBASE_EMBEDDING_MODEL in src/vs/workbench/contrib/void/common/codebaseIndexTypes.ts
# Needs: Ollama.app installed in /Applications (its runtime is copied, MIT licensed)
#        and internet once, to download the models.
set -euo pipefail

MODELS=("${1:-qwen2.5-coder:1.5b}" "nomic-embed-text:v1.5")
SRC="${OLLAMA_APP:-/Applications/Ollama.app}/Contents/Resources"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/.build/ollama"
STAGE_PORT=11499

[ -x "$SRC/ollama" ] || { echo "Ollama.app not found at $SRC (set OLLAMA_APP=/path/to/Ollama.app)"; exit 1; }
echo "Using $("$SRC/ollama" --version 2>/dev/null | tail -1) from $SRC"

# 1. Runtime: binaries + dylibs, thinned to arm64. MLX engine and x86 CPU backends are left out.
mkdir -p "$OUT/licenses" "$OUT/models"
rm -f "$OUT"/ollama "$OUT"/llama-server "$OUT"/*.dylib
for f in ollama llama-server; do cp "$SRC/$f" "$OUT/$f"; done
for f in "$SRC"/lib*.dylib; do cp -P "$f" "$OUT/"; done   # -P keeps the version symlinks
for f in "$OUT"/ollama "$OUT"/llama-server "$OUT"/*.dylib; do
	[ -L "$f" ] && continue
	if lipo -archs "$f" 2>/dev/null | grep -q ' '; then lipo -thin arm64 "$f" -output "$f.arm64" && mv "$f.arm64" "$f"; fi
done
cp "$SRC"/*LICENSE* "$SRC"/*NOTICE* "$OUT/licenses/" 2>/dev/null || true

# 2. Models: pull them into the bundled models folder with a temporary private server.
OLLAMA_HOST="127.0.0.1:$STAGE_PORT" OLLAMA_MODELS="$OUT/models" "$OUT/ollama" serve >/dev/null 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
for _ in $(seq 1 30); do curl -s "127.0.0.1:$STAGE_PORT" >/dev/null && break; sleep 0.5; done
for MODEL in "${MODELS[@]}"; do
	OLLAMA_HOST="127.0.0.1:$STAGE_PORT" "$OUT/ollama" pull "$MODEL"
	OLLAMA_HOST="127.0.0.1:$STAGE_PORT" "$OUT/ollama" show "$MODEL" --license > "$OUT/licenses/MODEL_LICENSE-${MODEL//[:\/]/_}.txt"
done

echo "Staged in $OUT:"; du -sh "$OUT" "$OUT/models"
