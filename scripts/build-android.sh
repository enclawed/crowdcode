#!/usr/bin/env bash
# Builds the CrowdCode™ Android app: tests, signed release APK, checks.
#
#   scripts/build-android.sh           build in Docker (the image is built the first time)
#   scripts/build-android.sh --local   build with this machine's JAVA_HOME (JDK 17) and
#                                      ANDROID_HOME (platform 35, build-tools 35.0.0)
#
# Writes dist/android/CrowdCode-<version>.apk and its .sha256 (version from package.json).
# Signs with the release key in ~/.config/crowdcode-release/ (made on first use; back it up:
# without it, updates cannot install over the app). Copies the APK to the Windows user's
# Downloads folder on WSL (or to $CC_APK_COPY_TO when set).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEYDIR="${CC_ANDROID_KEYDIR:-$HOME/.config/crowdcode-release}"
KEY="$KEYDIR/android-release.jks"
PASS="$KEYDIR/android-release.pass"
IMAGE="crowdcode-android-build"
VOLUME="crowdcode-android-gradle"
MODE="docker"
[ "${1:-}" = "--local" ] && MODE="local"

VERSION="$(node -p "require('$ROOT/package.json').version")"
echo "CrowdCode™ Android ${VERSION} (${MODE} build)"

# --- the release key (never in the repository) ---
if [ ! -f "$KEY" ]; then
  echo "No release key yet: making one in $KEYDIR"
  mkdir -p "$KEYDIR"
  chmod 700 "$KEYDIR"
  ( umask 077; head -c 48 /dev/urandom | base64 | tr -d '/+=\n' > "$PASS" )
  chmod 600 "$PASS"
  keytool -genkeypair -keystore "$KEY" -storetype PKCS12 -alias crowdcode \
    -keyalg RSA -keysize 4096 -validity 10958 \
    -dname "CN=Enclawed CrowdCode, O=Enclawed Inc." \
    -storepass:file "$PASS" -keypass:file "$PASS" > /dev/null
  chmod 600 "$KEY"
  echo "Made $KEY. Back it up (and $PASS): without it, updates cannot install over the app."
fi
[ -f "$PASS" ] || { echo "missing $PASS (the key's password)" >&2; exit 1; }

# --- build ---
rm -rf "$ROOT/android/app/build/outputs/apk/release" "$ROOT/android/app/build/verify"
if [ "$MODE" = "docker" ]; then
  HASH="$(sha256sum "$ROOT/android/docker/Dockerfile" | cut -c1-12)"
  if ! docker image inspect "$IMAGE:$HASH" > /dev/null 2>&1; then
    docker build -t "$IMAGE:$HASH" "$ROOT/android/docker"
  fi
  docker volume create "$VOLUME" > /dev/null
  docker run --rm \
    --user "$(id -u):$(id -g)" \
    -v "$ROOT:/work" \
    -v "$VOLUME:/gradle" \
    -v "$KEYDIR:/keys:ro" \
    -e CC_KEYSTORE=/keys/android-release.jks \
    -e CC_KEYSTORE_PASS_FILE=/keys/android-release.pass \
    -w /work/android \
    "$IMAGE:$HASH" ./docker/build-in-container.sh
else
  : "${JAVA_HOME:?set JAVA_HOME to a JDK 17}" "${ANDROID_HOME:?set ANDROID_HOME to the Android SDK}"
  ( cd "$ROOT/android" && CC_KEYSTORE="$KEY" CC_KEYSTORE_PASS_FILE="$PASS" ./docker/build-in-container.sh )
fi

# --- results ---
DIST="$ROOT/dist/android"
APK="$DIST/CrowdCode-${VERSION}.apk"
mkdir -p "$DIST"
cp "$ROOT/android/app/build/outputs/apk/release/app-release.apk" "$APK"
( cd "$DIST" && sha256sum "CrowdCode-${VERSION}.apk" > "CrowdCode-${VERSION}.apk.sha256" )
echo
grep -E "^Signer #1 certificate (DN|SHA-256)|^Verified using" "$ROOT/android/app/build/verify/apksigner.txt" || true
grep -E "^package:|^sdkVersion|^targetSdkVersion|^application-label:" "$ROOT/android/app/build/verify/badging.txt" || true
echo "APK:    $APK ($(stat -c %s "$APK") bytes)"
echo "SHA256: $(cut -d' ' -f1 "$APK.sha256")"

# --- a copy for the Windows side (WSL) ---
DEST="${CC_APK_COPY_TO:-}"
if [ -z "$DEST" ] && command -v cmd.exe > /dev/null 2>&1 && command -v wslpath > /dev/null 2>&1; then
  WINPROFILE="$(cd /mnt/c 2>/dev/null && cmd.exe /c 'echo %USERPROFILE%' 2>/dev/null | tr -d '\r' || true)"
  [ -n "$WINPROFILE" ] && DEST="$(wslpath "$WINPROFILE" 2>/dev/null)/Downloads"
fi
if [ -n "$DEST" ] && [ -d "$DEST" ]; then
  cp "$APK" "$APK.sha256" "$DEST/"
  echo "Copied to $DEST"
fi
