#!/usr/bin/env bash
# Runs inside the build container (or any shell with JAVA_HOME and ANDROID_HOME set):
# unit tests, the signed release APK, then checks of the result.
# Called by scripts/build-android.sh; the working directory is android/.
set -euo pipefail

BT="${ANDROID_HOME}/build-tools/35.0.0"
./gradlew --no-daemon --console=plain testDebugUnitTest testReleaseUnitTest assembleRelease

APK=app/build/outputs/apk/release/app-release.apk
[ -f "$APK" ] || { echo "no signed release APK was built (is the signing key passed?)" >&2; exit 1; }

OUT=app/build/verify
mkdir -p "$OUT"
"$BT/apksigner" verify --verbose --print-certs "$APK" > "$OUT/apksigner.txt"
"$BT/aapt2" dump badging "$APK" > "$OUT/badging.txt"
"$BT/aapt2" dump xmltree --file AndroidManifest.xml "$APK" > "$OUT/manifest.txt"
"$BT/zipalign" -c -P 16 -v 4 "$APK" > "$OUT/zipalign.txt"
echo "verified: $(grep -c . "$OUT/apksigner.txt") apksigner lines"
