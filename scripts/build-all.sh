#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

OUT_DIR="${1:-./dist}"
BUNDLE_DIR="./bin/bundled"
EASYTIER_VERSION="${EASYTIER_VERSION:-2.7.2}"
CACHE_ROOT="${ETDECK_HOME:-$HOME/.etdeck}/cache/easytier"
MIRROR_URL="${EASYTIER_MIRROR_URL:-}"

BUILD_TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/etdeck-build.XXXXXX")"
cleanup_tmps() {
  if [ -n "${BUILD_TMP_ROOT:-}" ] && [ -d "$BUILD_TMP_ROOT" ]; then
    rm -rf "$BUILD_TMP_ROOT"
  fi
}
trap cleanup_tmps EXIT

make_temp_dir() {
  mktemp -d "$BUILD_TMP_ROOT/work.XXXXXX"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    python3 - "$1" <<'PY'
import hashlib, sys
h = hashlib.sha256()
with open(sys.argv[1], "rb") as f:
    for chunk in iter(lambda: f.read(65536), b""):
        h.update(chunk)
print(h.hexdigest())
PY
  fi
}

mkdir -p \
  "$OUT_DIR" \
  ./bin \
  "$BUNDLE_DIR/linux-amd64" \
  "$BUNDLE_DIR/linux-arm64" \
  "$BUNDLE_DIR/darwin-amd64" \
  "$BUNDLE_DIR/darwin-arm64" \
  "$BUNDLE_DIR/windows-amd64"

HOST_EXT=""
case "$(uname -s 2>/dev/null || echo Linux)" in
  MINGW*|MSYS*|CYGWIN*) HOST_EXT=".exe" ;;
esac

echo "Building etdeck (local host)..."
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "./bin/etdeck${HOST_EXT}.tmp" ./cmd/etdeck
mv -f "./bin/etdeck${HOST_EXT}.tmp" "./bin/etdeck${HOST_EXT}"
if [ -z "$HOST_EXT" ]; then
  chmod 0755 "./bin/etdeck"
fi

for pair in "linux amd64" "linux arm64" "darwin amd64" "darwin arm64" "windows amd64"; do
  read -r GOOS GOARCH <<< "$pair"
  EXT=""
  if [ "$GOOS" = "windows" ]; then EXT=".exe"; fi
  OUT="$OUT_DIR/etdeck-${GOOS}-${GOARCH}${EXT}"
  echo "Building $OUT ..."
  CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" go build -trimpath -ldflags="-s -w" -o "${OUT}.tmp" ./cmd/etdeck
  mv -f "${OUT}.tmp" "$OUT"
  cp -f "$OUT" "$BUNDLE_DIR/${GOOS}-${GOARCH}/etdeck${EXT}.tmp"
  mv -f "$BUNDLE_DIR/${GOOS}-${GOARCH}/etdeck${EXT}.tmp" "$BUNDLE_DIR/${GOOS}-${GOARCH}/etdeck${EXT}"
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

  python3 - "$zip_file" "$dest_dir" "$core_name" "$cli_name" <<'PY'
import os, sys, zipfile
zip_path, dest_dir, core_name, cli_name = sys.argv[1:5]
os.makedirs(dest_dir, exist_ok=True)
wanted = {core_name, cli_name}
extracted = set()
max_bytes = 512 * 1024 * 1024
total = 0
with zipfile.ZipFile(zip_path, "r") as zf:
    for info in zf.infolist():
        name = info.filename
        if not name or "\x00" in name or "\\" in name or name.startswith("/") or ".." in name.split("/"):
            raise RuntimeError(f"unsafe zip member path: {name}")
        if (info.external_attr >> 16) & 0o170000 == 0o120000:
            raise RuntimeError(f"symlink rejected in zip: {name}")
        if info.is_dir():
            continue
        base = os.path.basename(name)
        if base in wanted and base not in extracted:
            out_path = os.path.join(dest_dir, base)
            tmp_path = out_path + ".tmp"
            with zf.open(info, "r") as src, open(tmp_path, "wb") as dst:
                while True:
                    chunk = src.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise RuntimeError("zip extraction exceeded size cap")
                    dst.write(chunk)
            os.replace(tmp_path, out_path)
            extracted.add(base)
if core_name not in extracted:
    raise RuntimeError(f"{core_name} not found inside {zip_path}")
PY

  if [ ! -f "$dest_dir/$core_name" ]; then
    echo "ERROR: $dest_dir/$core_name missing after extraction" >&2
    exit 1
  fi
  if [ -z "$ext" ]; then
    chmod 0755 "$dest_dir/$core_name"
    if [ -f "$dest_dir/$cli_name" ]; then
      chmod 0755 "$dest_dir/$cli_name"
    fi
  fi
}

bundle_easytier_target() {
  local goos="$1"
  local goarch="$2"
  local asset_os="$3"
  local asset_arch="$4"
  local ext=""
  if [ "$goos" = "windows" ]; then ext=".exe"; fi
  local dest_dir="$BUNDLE_DIR/${goos}-${goarch}"
  local cache_dir="$CACHE_ROOT/v${EASYTIER_VERSION}-${goos}-${goarch}"
  local core_name="easytier-core${ext}"
  local cli_name="easytier-cli${ext}"
  local stamp_file="$dest_dir/.easytier-version"

  if [ -f "$dest_dir/$core_name" ] && [ -f "$dest_dir/$cli_name" ]; then
    if [ ! -f "$stamp_file" ] || [ "$(cat "$stamp_file" 2>/dev/null || true)" = "$EASYTIER_VERSION" ]; then
      printf '%s\n' "$EASYTIER_VERSION" > "$stamp_file"
      echo "Bundled EasyTier v${EASYTIER_VERSION} (${goos}/${goarch}) already present."
      return 0
    fi
  fi

  if [ -f "$cache_dir/$core_name" ] && [ -f "$cache_dir/$cli_name" ]; then
    echo "Copying EasyTier v${EASYTIER_VERSION} (${goos}/${goarch}) from local cache..."
    cp -f "$cache_dir/$core_name" "$dest_dir/$core_name.tmp"
    mv -f "$dest_dir/$core_name.tmp" "$dest_dir/$core_name"
    cp -f "$cache_dir/$cli_name" "$dest_dir/$cli_name.tmp"
    mv -f "$dest_dir/$cli_name.tmp" "$dest_dir/$cli_name"
    if [ -z "$ext" ]; then
      chmod 0755 "$dest_dir/$core_name" "$dest_dir/$cli_name"
    fi
    printf '%s\n' "$EASYTIER_VERSION" > "$stamp_file"
    return 0
  fi

  local asset="easytier-${asset_os}-${asset_arch}-v${EASYTIER_VERSION}.zip"
  local raw_url="https://github.com/EasyTier/EasyTier/releases/download/v${EASYTIER_VERSION}/${asset}"
  local dl_url="$raw_url"
  if [ -n "$MIRROR_URL" ]; then
    if [[ "$MIRROR_URL" != https://* ]]; then
      echo "ERROR: EASYTIER_MIRROR_URL must start with https://" >&2
      exit 1
    fi
    local clean_mirror="${MIRROR_URL%/}"
    dl_url="${clean_mirror}/${raw_url}"
  fi

  local work_dir
  work_dir="$(make_temp_dir)"
  local tmp_zip="$work_dir/$asset"
  echo "Bundling EasyTier v${EASYTIER_VERSION} (${goos}/${goarch}) from ${dl_url} ..."
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$tmp_zip" "$dl_url"

  local sha_var="EASYTIER_SHA256_$(printf '%s_%s' "$asset_os" "$asset_arch" | tr '[:lower:]-' '[:upper:]_')"
  local expected_sha="${!sha_var:-}"
  if [ -n "$expected_sha" ]; then
    local actual_sha
    actual_sha="$(sha256_file "$tmp_zip")"
    if [ "$actual_sha" != "$(printf '%s' "$expected_sha" | tr '[:upper:]' '[:lower:]')" ]; then
      echo "ERROR: SHA256 mismatch for $asset (expected $expected_sha, got $actual_sha)" >&2
      exit 1
    fi
  fi

  extract_easytier_zip "$tmp_zip" "$dest_dir" "$ext"
  printf '%s\n' "$EASYTIER_VERSION" > "$stamp_file"

  mkdir -p "$cache_dir"
  cp -f "$dest_dir/$core_name" "$cache_dir/$core_name"
  if [ -f "$dest_dir/$cli_name" ]; then
    cp -f "$dest_dir/$cli_name" "$cache_dir/$cli_name"
  fi
}

bundle_easytier_target "linux" "amd64" "linux" "x86_64"
bundle_easytier_target "linux" "arm64" "linux" "aarch64"
bundle_easytier_target "darwin" "amd64" "macos" "x86_64"
bundle_easytier_target "darwin" "arm64" "macos" "aarch64"
bundle_easytier_target "windows" "amd64" "windows" "x86_64"

pack_bundle_tar() {
  local goos="$1"
  local goarch="$2"
  local archive="$OUT_DIR/etdeck-bundle-${goos}-${goarch}.tar.gz"
  local stage
  stage="$(make_temp_dir)"
  cp -f "$OUT_DIR/etdeck-${goos}-${goarch}" "$stage/etdeck"
  chmod 0755 "$stage/etdeck"
  mkdir -p "$stage/bundled"
  if [ "$goos" = "darwin" ]; then
    cp -a "$BUNDLE_DIR/darwin-${goarch}" "$stage/bundled/"
  fi
  cp -a "$BUNDLE_DIR/linux-amd64" "$stage/bundled/"
  cp -a "$BUNDLE_DIR/linux-arm64" "$stage/bundled/"
  rm -f "$stage/bundled"/*/.easytier-version
  tar -czf "$archive" -C "$stage" etdeck bundled
  echo "Packed $archive"
}

pack_bundle_zip() {
  local goos="$1"
  local goarch="$2"
  local archive="$OUT_DIR/etdeck-bundle-${goos}-${goarch}.zip"
  local stage
  stage="$(make_temp_dir)"
  cp -f "$OUT_DIR/etdeck-${goos}-${goarch}.exe" "$stage/etdeck.exe"
  mkdir -p "$stage/bundled"
  cp -a "$BUNDLE_DIR/windows-amd64" "$stage/bundled/"
  cp -a "$BUNDLE_DIR/linux-amd64" "$stage/bundled/"
  cp -a "$BUNDLE_DIR/linux-arm64" "$stage/bundled/"
  rm -f "$stage/bundled"/*/.easytier-version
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
  echo "Packed $archive"
}

pack_bundle_tar "linux" "amd64"
pack_bundle_tar "linux" "arm64"
pack_bundle_tar "darwin" "amd64"
pack_bundle_tar "darwin" "arm64"
pack_bundle_zip "windows" "amd64"

echo "Generating $OUT_DIR/SHA256SUMS.txt ..."
(
  cd "$OUT_DIR"
  : > SHA256SUMS.txt
  for f in \
    etdeck-linux-amd64 \
    etdeck-linux-arm64 \
    etdeck-darwin-amd64 \
    etdeck-darwin-arm64 \
    etdeck-windows-amd64.exe \
    etdeck-bundle-linux-amd64.tar.gz \
    etdeck-bundle-linux-arm64.tar.gz \
    etdeck-bundle-darwin-amd64.tar.gz \
    etdeck-bundle-darwin-arm64.tar.gz \
    etdeck-bundle-windows-amd64.zip; do
    printf '%s  %s\n' "$(sha256_file "$f")" "$f" >> SHA256SUMS.txt
  done
)

echo "Done. Binaries written to ./bin/etdeck${HOST_EXT}, $BUNDLE_DIR, and $OUT_DIR"
