#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

OUT_DIR="${1:-./dist}"
OUT_ABS="$(mkdir -p "$OUT_DIR" && cd "$OUT_DIR" && pwd)"
APK_NAME="etdeck-android-arm64.apk"
VERSION_NAME="${ETDECK_VERSION_NAME:-0.1.0}"
VERSION_CODE="${ETDECK_VERSION_CODE:-1}"
CARGO_PROFILE="${ETDECK_ANDROID_CARGO_PROFILE:-release}"
WORK_CACHE="${ETDECK_ANDROID_CACHE_DIR:-/tmp/et-android-build}"
GRADLE_VERSION="8.10.2"
SKIP_RUST="${ETDECK_ANDROID_SKIP_RUST:-0}"

mkdir -p "$WORK_CACHE/cargo-home" "$WORK_CACHE/target" "$WORK_CACHE/gradle-home" "$WORK_CACHE/tools"

# Resolve builder image: prefer dedicated image, fallback to existing local Android image to save disk
BUILDER_IMAGE="${ANDROID_BUILDER_IMAGE:-}"
if [ -z "$BUILDER_IMAGE" ]; then
  if docker image inspect wgq-easytier-android:latest >/dev/null 2>&1; then
    BUILDER_IMAGE="wgq-easytier-android:latest"
  elif docker image inspect wgq-rustdesk-dev:android >/dev/null 2>&1; then
    BUILDER_IMAGE="wgq-rustdesk-dev:android"
  else
    echo "Building wgq-easytier-android:latest from dev/Dockerfile.android ..."
    docker build --network=host \
      --build-arg http_proxy="${http_proxy:-}" \
      --build-arg https_proxy="${https_proxy:-}" \
      -f dev/Dockerfile.android -t wgq-easytier-android:latest .
    BUILDER_IMAGE="wgq-easytier-android:latest"
  fi
fi

# Ensure persistent local release keystore outside repo (~/.etdeck/android-release.keystore)
ETDECK_HOME_DIR="${ETDECK_HOME:-$HOME/.etdeck}"
mkdir -p "$ETDECK_HOME_DIR"
chmod 700 "$ETDECK_HOME_DIR" 2>/dev/null || true

KEYSTORE_PATH="${ANDROID_KEYSTORE_PATH:-$ETDECK_HOME_DIR/android-release.keystore}"
KEYSTORE_PASS="${ANDROID_KEYSTORE_PASS:-}"
KEY_ALIAS="${ANDROID_KEY_ALIAS:-etdeck}"
KEY_PASS="${ANDROID_KEY_PASS:-}"
KEYSTORE_PASS_FILE="$ETDECK_HOME_DIR/android-release.pass"

if [ -z "$KEYSTORE_PASS" ]; then
  if [ -f "$KEYSTORE_PASS_FILE" ]; then
    KEYSTORE_PASS="$(tr -d '\r\n' < "$KEYSTORE_PASS_FILE")"
  else
    KEYSTORE_PASS="$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')"
    umask 077
    printf '%s\n' "$KEYSTORE_PASS" > "$KEYSTORE_PASS_FILE"
  fi
fi
if [ -z "$KEY_PASS" ]; then
  KEY_PASS="$KEYSTORE_PASS"
fi

HOST_UID="$(id -u)"
HOST_GID="$(id -g)"

if [ ! -f "$KEYSTORE_PATH" ]; then
  echo "Generating persistent release keystore at $KEYSTORE_PATH ..."
  docker run --rm \
    -e KEYSTORE_FILENAME="$(basename "$KEYSTORE_PATH")" \
    -e KEY_ALIAS="$KEY_ALIAS" \
    -e KEYSTORE_PASS="$KEYSTORE_PASS" \
    -e KEY_PASS="$KEY_PASS" \
    -e HOST_UID="$HOST_UID" \
    -e HOST_GID="$HOST_GID" \
    -v "$(dirname "$KEYSTORE_PATH"):/ks" \
    "$BUILDER_IMAGE" bash -lc '
      set -euo pipefail
      keytool -genkeypair -v \
        -keystore "/ks/${KEYSTORE_FILENAME}" \
        -storetype PKCS12 \
        -alias "${KEY_ALIAS}" \
        -keyalg RSA -keysize 2048 -validity 10000 \
        -storepass:env KEYSTORE_PASS -keypass:env KEY_PASS \
        -dname "CN=ETDeck Android, OU=wgq-easytier, O=wgq, C=CN" >/dev/null
      chown "${HOST_UID}:${HOST_GID}" "/ks/${KEYSTORE_FILENAME}"
      chmod 600 "/ks/${KEYSTORE_FILENAME}"
    '
fi

# Parse http_proxy / https_proxy for Gradle JVM options
GRADLE_PROXY_OPTS=""
PROXY_URL="${https_proxy:-${HTTPS_PROXY:-${http_proxy:-${HTTP_PROXY:-}}}}"
if [ -n "$PROXY_URL" ]; then
  read -r P_HOST P_PORT <<< "$(python3 - "$PROXY_URL" <<'PY'
import sys, urllib.parse
u = urllib.parse.urlparse(sys.argv[1])
if u.hostname and u.port:
    print(u.hostname, u.port)
else:
    print("", "")
PY
)"
  if [ -n "${P_HOST:-}" ] && [ -n "${P_PORT:-}" ]; then
    GRADLE_PROXY_OPTS="-Dhttp.proxyHost=${P_HOST} -Dhttp.proxyPort=${P_PORT} -Dhttps.proxyHost=${P_HOST} -Dhttps.proxyPort=${P_PORT} -Dhttp.nonProxyHosts=localhost|127.0.0.1"
  fi
fi

echo "=== Building ETDeck Android arm64-v8a APK (image: $BUILDER_IMAGE, profile: $CARGO_PROFILE) ==="

docker run --rm --network=host \
  -e http_proxy="${http_proxy:-}" -e https_proxy="${https_proxy:-}" \
  -e HTTP_PROXY="${HTTP_PROXY:-}" -e HTTPS_PROXY="${HTTPS_PROXY:-}" \
  -e NO_PROXY="${NO_PROXY:-}" -e no_proxy="${no_proxy:-}" \
  -e RUSTUP_HOME=/opt/rustup \
  -e RUSTUP_TOOLCHAIN=stable \
  -e CARGO_HOME=/build/cargo-home \
  -e CARGO_TARGET_DIR=/build/target \
  -e CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS="" \
  -e GRADLE_USER_HOME=/build/gradle-home \
  -e ANDROID_KEYSTORE_PATH="/ks/$(basename "$KEYSTORE_PATH")" \
  -e ANDROID_KEYSTORE_PASS="$KEYSTORE_PASS" \
  -e ANDROID_KEY_ALIAS="$KEY_ALIAS" \
  -e ANDROID_KEY_PASS="$KEY_PASS" \
  -e SKIP_RUST="$SKIP_RUST" \
  -e CARGO_PROFILE="$CARGO_PROFILE" \
  -e VERSION_NAME="$VERSION_NAME" \
  -e VERSION_CODE="$VERSION_CODE" \
  -e GRADLE_VERSION="$GRADLE_VERSION" \
  -e GRADLE_PROXY_OPTS="$GRADLE_PROXY_OPTS" \
  -e HOST_UID="$HOST_UID" \
  -e HOST_GID="$HOST_GID" \
  -v "$REPO_ROOT:/workspace" \
  -v "$WORK_CACHE:/build" \
  -v "$(dirname "$KEYSTORE_PATH"):/ks:ro" \
  -v "$OUT_ABS:/out" \
  "$BUILDER_IMAGE" bash -lc '
    set -euo pipefail
    export PATH="/opt/gradle/gradle-${GRADLE_VERSION}/bin:/opt/cargo/bin:$PATH"

    # Ensure libprotobuf-dev (descriptor.proto / timestamp.proto) is present
    if [ ! -f /usr/include/google/protobuf/descriptor.proto ]; then
      apt-get update -qq && apt-get install -y -qq --no-install-recommends libprotobuf-dev >/dev/null
    fi

    # Detect NDK sysroot for kcp-sys bindgen
    NDK_DIR="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-${NDK_HOME:-}}}"
    if [ -z "$NDK_DIR" ]; then
      NDK_DIR="$(ls -d /opt/android-sdk/ndk/* 2>/dev/null | sort -V | tail -n 1)"
    fi
    export ANDROID_NDK_HOME="$NDK_DIR"
    export ANDROID_NDK_ROOT="$NDK_DIR"
    export BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android="--sysroot=${NDK_DIR}/toolchains/llvm/prebuilt/linux-x86_64/sysroot"

    JNI_DIR="/workspace/android/app/src/main/jniLibs/arm64-v8a"
    mkdir -p "$JNI_DIR"

    if [ "$SKIP_RUST" != "1" ] || [ ! -f "$JNI_DIR/libeasytier_android_jni.so" ]; then
      echo "[1/3] Compiling libeasytier_android_jni.so (arm64-v8a, profile=$CARGO_PROFILE) ..."
      cd /workspace/easytier/easytier-contrib/easytier-android-jni
      if [ "$CARGO_PROFILE" = "release" ]; then
        cargo ndk -t arm64-v8a -p 26 build --release
        SO_SRC="/build/target/aarch64-linux-android/release/libeasytier_android_jni.so"
      else
        cargo ndk -t arm64-v8a -p 26 build --profile "$CARGO_PROFILE"
        SO_SRC="/build/target/aarch64-linux-android/${CARGO_PROFILE}/libeasytier_android_jni.so"
      fi
      cp -f "$SO_SRC" "$JNI_DIR/libeasytier_android_jni.so"
      echo "JNI library built:"
      ls -lh "$JNI_DIR/libeasytier_android_jni.so"
      readelf -d "$JNI_DIR/libeasytier_android_jni.so" | grep -E "NEEDED|SONAME" || true
    else
      echo "[1/3] Reusing existing $JNI_DIR/libeasytier_android_jni.so"
    fi

    # Ensure Gradle binary is available
    if ! command -v gradle >/dev/null 2>&1; then
      GRADLE_LOCAL="/build/tools/gradle-${GRADLE_VERSION}"
      if [ ! -x "${GRADLE_LOCAL}/bin/gradle" ]; then
        echo "Downloading Gradle ${GRADLE_VERSION} into cache..."
        curl -fsSL "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" -o /tmp/gradle.zip
        unzip -q -o /tmp/gradle.zip -d /build/tools
        rm -f /tmp/gradle.zip
      fi
      export PATH="${GRADLE_LOCAL}/bin:$PATH"
    fi

    echo "[2/3] Running Kotlin unit tests and assembling signed arm64-v8a Release APK ..."
    cd /workspace/android
    # shellcheck disable=SC2086
    gradle --no-daemon $GRADLE_PROXY_OPTS \
      -PETDECK_VERSION_NAME="$VERSION_NAME" \
      -PETDECK_VERSION_CODE="$VERSION_CODE" \
      :app:testReleaseUnitTest :app:assembleRelease

    APK_SRC="/workspace/android/app/build/outputs/apk/release/app-release.apk"
    if [ ! -f "$APK_SRC" ]; then
      echo "ERROR: APK output not found at $APK_SRC" >&2
      exit 1
    fi

    echo "[3/3] Verifying APK signature and ABI contents ..."
    APKSIGNER="$(ls /opt/android-sdk/build-tools/*/apksigner 2>/dev/null | sort -V | tail -n 1)"
    if [ -n "$APKSIGNER" ]; then
      "$APKSIGNER" verify --print-certs "$APK_SRC"
    fi
    unzip -l "$APK_SRC" | grep -E "lib/.*\.so" || true

    cp -f "$APK_SRC" "/out/etdeck-android-arm64.apk"
    chown -R "${HOST_UID}:${HOST_GID}" /out/etdeck-android-arm64.apk /workspace/android/app/build /workspace/android/.gradle /workspace/android/app/src/main/jniLibs 2>/dev/null || true
  '

SHA_VAL="$(sha256sum "$OUT_ABS/$APK_NAME" | awk '{print $1}')"
printf '%s  %s\n' "$SHA_VAL" "$APK_NAME" > "$OUT_ABS/${APK_NAME}.sha256"
echo "=== Done ==="
ls -lh "$OUT_ABS/$APK_NAME"
echo "SHA-256: $SHA_VAL"
