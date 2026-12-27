#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="${1:-./dist}"
mkdir -p "$OUT_DIR" ./bin

echo "Building etdeck (local host)..."
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ./bin/etdeck ./cmd/etdeck

for pair in "linux amd64" "linux arm64" "windows amd64"; do
  read -r GOOS GOARCH <<< "$pair"
  EXT=""
  if [ "$GOOS" = "windows" ]; then EXT=".exe"; fi
  OUT="$OUT_DIR/etdeck-${GOOS}-${GOARCH}${EXT}"
  echo "Building $OUT ..."
  CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" go build -trimpath -ldflags="-s -w" -o "$OUT" ./cmd/etdeck
done

echo "Done. Binaries written to ./bin/etdeck and $OUT_DIR"
