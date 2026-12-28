#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="${1:-./dist}"
BUNDLE_DIR="./bin/bundled"
EASYTIER_VERSION="${EASYTIER_VERSION:-2.7.2}"
CACHE_ROOT="${ETDECK_HOME:-$HOME/.etdeck}/cache/easytier"
MIRROR_URL="${EASYTIER_MIRROR_URL:-}"

mkdir -p "$OUT_DIR" ./bin "$BUNDLE_DIR/linux-amd64" "$BUNDLE_DIR/linux-arm64" "$BUNDLE_DIR/windows-amd64"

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
  cp -f "$OUT" "$BUNDLE_DIR/${GOOS}-${GOARCH}/etdeck${EXT}"
  if [ "$GOOS" != "windows" ]; then
    chmod 0755 "$OUT" "$BUNDLE_DIR/${GOOS}-${GOARCH}/etdeck"
  fi
done

extract_easytier_zip() {
  local zip_file="$1"
  local dest_dir="$2"
  local ext="${3:-}"
  local core_name="easytier-core${ext}"
  local cli_name="easytier-cli${ext}"
  if command -v unzip >/dev/null 2>&1; then
    local tmp_dir
    tmp_dir="$(mktemp -d)"
    unzip -q "$zip_file" -d "$tmp_dir"
    find "$tmp_dir" -type f -name "$core_name" -exec cp -f {} "$dest_dir/$core_name" \;
    find "$tmp_dir" -type f -name "$cli_name" -exec cp -f {} "$dest_dir/$cli_name" \;
    rm -rf "$tmp_dir"
  else
    python3 - "$zip_file" "$dest_dir" "$core_name" "$cli_name" <<'PY'
import os, sys, zipfile
zip_path, dest_dir, core_name, cli_name = sys.argv[1:5]
with zipfile.ZipFile(zip_path) as zf:
    for info in zf.infolist():
        base = os.path.basename(info.filename)
        if base in (core_name, cli_name):
            out_path = os.path.join(dest_dir, base)
            with zf.open(info) as src, open(out_path, "wb") as dst:
                dst.write(src.read())
PY
  fi
  if [ -z "$ext" ]; then
    chmod 0755 "$dest_dir/$core_name"
    [ -f "$dest_dir/$cli_name" ] && chmod 0755 "$dest_dir/$cli_name"
  fi
}

bundle_easytier_target() {
  local goos="$1"
  local goarch="$2"
  local asset_arch="$3"
  local ext=""
  if [ "$goos" = "windows" ]; then ext=".exe"; fi
  local dest_dir="$BUNDLE_DIR/${goos}-${goarch}"
  local cache_dir="$CACHE_ROOT/v${EASYTIER_VERSION}-${goos}-${goarch}"
  local core_name="easytier-core${ext}"
  local cli_name="easytier-cli${ext}"

  if [ -f "$dest_dir/$core_name" ] && [ -f "$dest_dir/$cli_name" ]; then
    echo "Bundled EasyTier v${EASYTIER_VERSION} (${goos}/${goarch}) already present."
    return 0
  fi

  if [ -f "$cache_dir/$core_name" ] && [ -f "$cache_dir/$cli_name" ]; then
    echo "Copying EasyTier v${EASYTIER_VERSION} (${goos}/${goarch}) from local cache..."
    cp -f "$cache_dir/$core_name" "$dest_dir/$core_name"
    cp -f "$cache_dir/$cli_name" "$dest_dir/$cli_name"
    if [ -z "$ext" ]; then
      chmod 0755 "$dest_dir/$core_name" "$dest_dir/$cli_name"
    fi
    return 0
  fi

  local asset="easytier-${goos}-${asset_arch}-v${EASYTIER_VERSION}.zip"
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
  echo "Bundling EasyTier v${EASYTIER_VERSION} (${goos}/${goarch}) from ${dl_url} ..."
  curl -fsSL --retry 3 -o "$tmp_zip" "$dl_url"
  extract_easytier_zip "$tmp_zip" "$dest_dir" "$ext"
  rm -f "$tmp_zip"
}

bundle_easytier_target "linux" "amd64" "x86_64"
bundle_easytier_target "linux" "arm64" "aarch64"
bundle_easytier_target "windows" "amd64" "x86_64"

pack_bundle_tar() {
  local goos="$1"
  local goarch="$2"
  local archive="$OUT_DIR/etdeck-bundle-${goos}-${goarch}.tar.gz"
  local stage
  stage="$(mktemp -d)"
  cp -f "$OUT_DIR/etdeck-${goos}-${goarch}" "$stage/etdeck"
  chmod 0755 "$stage/etdeck"
  mkdir -p "$stage/bundled"
  cp -a "$BUNDLE_DIR/linux-amd64" "$stage/bundled/"
  cp -a "$BUNDLE_DIR/linux-arm64" "$stage/bundled/"
  tar -czf "$archive" -C "$stage" etdeck bundled
  rm -rf "$stage"
  echo "Packed $archive"
}

pack_bundle_zip() {
  local goos="$1"
  local goarch="$2"
  local archive="$OUT_DIR/etdeck-bundle-${goos}-${goarch}.zip"
  local stage
  stage="$(mktemp -d)"
  cp -f "$OUT_DIR/etdeck-${goos}-${goarch}.exe" "$stage/etdeck.exe"
  mkdir -p "$stage/bundled"
  cp -a "$BUNDLE_DIR/windows-amd64" "$stage/bundled/"
  cp -a "$BUNDLE_DIR/linux-amd64" "$stage/bundled/"
  cp -a "$BUNDLE_DIR/linux-arm64" "$stage/bundled/"
  python3 - "$stage" "$archive" <<'PY'
import os, sys, zipfile
stage, out_zip = sys.argv[1:3]
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for root, _, files in os.walk(stage):
        for fn in sorted(files):
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, stage).replace(os.sep, "/")
            zf.write(full, rel)
PY
  rm -rf "$stage"
  echo "Packed $archive"
}

pack_bundle_tar "linux" "amd64"
pack_bundle_tar "linux" "arm64"
pack_bundle_zip "windows" "amd64"

echo "Generating $OUT_DIR/SHA256SUMS.txt ..."
(
  cd "$OUT_DIR"
  sha256sum \
    etdeck-linux-amd64 \
    etdeck-linux-arm64 \
    etdeck-windows-amd64.exe \
    etdeck-bundle-linux-amd64.tar.gz \
    etdeck-bundle-linux-arm64.tar.gz \
    etdeck-bundle-windows-amd64.zip \
    > SHA256SUMS.txt
)

echo "Done. Binaries written to ./bin/etdeck, $BUNDLE_DIR, and $OUT_DIR"
