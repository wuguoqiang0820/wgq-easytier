#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="${1:-./dist}"
BUNDLE_DIR="./bin/bundled"
EASYTIER_VERSION="${EASYTIER_VERSION:-2.7.2}"
CACHE_ROOT="${ETDECK_HOME:-$HOME/.etdeck}/cache/easytier"
MIRROR_URL="${EASYTIER_MIRROR_URL:-}"

mkdir -p "$OUT_DIR" ./bin "$BUNDLE_DIR/linux-amd64" "$BUNDLE_DIR/linux-arm64"

echo "Building etdeck (local host)..."
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ./bin/etdeck.tmp ./cmd/etdeck
mv -f ./bin/etdeck.tmp ./bin/etdeck
chmod 0755 ./bin/etdeck

for pair in "linux amd64" "linux arm64" "windows amd64"; do
  read -r GOOS GOARCH <<< "$pair"
  EXT=""
  if [ "$GOOS" = "windows" ]; then EXT=".exe"; fi
  OUT="$OUT_DIR/etdeck-${GOOS}-${GOARCH}${EXT}"
  echo "Building $OUT ..."
  CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" go build -trimpath -ldflags="-s -w" -o "$OUT" ./cmd/etdeck
  if [ "$GOOS" = "linux" ]; then
    cp -f "$OUT" "$BUNDLE_DIR/linux-${GOARCH}/etdeck"
    chmod 0755 "$BUNDLE_DIR/linux-${GOARCH}/etdeck"
  fi
done

extract_easytier_zip() {
  local zip_file="$1"
  local dest_dir="$2"
  if command -v unzip >/dev/null 2>&1; then
    local tmp_dir
    tmp_dir="$(mktemp -d)"
    unzip -q "$zip_file" -d "$tmp_dir"
    find "$tmp_dir" -type f -name 'easytier-core' -exec cp -f {} "$dest_dir/easytier-core" \;
    find "$tmp_dir" -type f -name 'easytier-cli' -exec cp -f {} "$dest_dir/easytier-cli" \;
    rm -rf "$tmp_dir"
  else
    python3 - "$zip_file" "$dest_dir" <<'PY'
import os, sys, zipfile
zip_path, dest_dir = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zip_path) as zf:
    for info in zf.infolist():
        base = os.path.basename(info.filename)
        if base in ("easytier-core", "easytier-cli"):
            out_path = os.path.join(dest_dir, base)
            with zf.open(info) as src, open(out_path, "wb") as dst:
                dst.write(src.read())
PY
  fi
  chmod 0755 "$dest_dir/easytier-core"
  [ -f "$dest_dir/easytier-cli" ] && chmod 0755 "$dest_dir/easytier-cli"
}

bundle_easytier_linux() {
  local goarch="$1"
  local asset_arch="$2"
  local dest_dir="$BUNDLE_DIR/linux-${goarch}"
  local cache_dir="$CACHE_ROOT/v${EASYTIER_VERSION}-linux-${goarch}"

  if [ -x "$dest_dir/easytier-core" ] && [ -x "$dest_dir/easytier-cli" ]; then
    echo "Bundled EasyTier v${EASYTIER_VERSION} (linux/${goarch}) already present."
    return 0
  fi

  if [ -f "$cache_dir/easytier-core" ] && [ -f "$cache_dir/easytier-cli" ]; then
    echo "Copying EasyTier v${EASYTIER_VERSION} (linux/${goarch}) from local cache..."
    cp -f "$cache_dir/easytier-core" "$dest_dir/easytier-core"
    cp -f "$cache_dir/easytier-cli" "$dest_dir/easytier-cli"
    chmod 0755 "$dest_dir/easytier-core" "$dest_dir/easytier-cli"
    return 0
  fi

  local asset="easytier-linux-${asset_arch}-v${EASYTIER_VERSION}.zip"
  local raw_url="https://github.com/EasyTier/EasyTier/releases/download/v${EASYTIER_VERSION}/${asset}"
  local dl_url="$raw_url"
  if [ -n "$MIRROR_URL" ]; then
    local clean_mirror="${MIRROR_URL%/}"
    if [[ "$clean_mirror" == *"{url}"* ]]; then
      dl_url="${clean_mirror//\{url\}/$raw_url}"
    else
      dl_url="${clean_mirror}/${raw_url}"
    fi
  fi

  local tmp_zip
  tmp_zip="$(mktemp /tmp/easytier-XXXXXX.zip)"
  echo "Bundling EasyTier v${EASYTIER_VERSION} (linux/${goarch}) from ${dl_url} ..."
  curl -fsSL --retry 3 -o "$tmp_zip" "$dl_url"
  extract_easytier_zip "$tmp_zip" "$dest_dir"
  rm -f "$tmp_zip"
}

bundle_easytier_linux "amd64" "x86_64"
bundle_easytier_linux "arm64" "aarch64"

echo "Done. Binaries written to ./bin/etdeck, $BUNDLE_DIR, and $OUT_DIR"
