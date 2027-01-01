#!/usr/bin/env bash
# Publish a CrowdCode™ release that is built and in the private release already, in order:
#   1. npm publish of dist/release/enclawed-crowdcode-<v>.tgz (skipped when npm has <v>), then
#      a check that npm's copy is byte-for-byte the local one (its integrity);
#   2. scripts/publish-public.sh (the public source snapshot; it asks before pushing);
#   3. the public GitHub release with the installers (skipped when it exists).
# Every file is checked against dist/release/SHA256SUMS first; any failure stops here.
# The website is deployed separately (it is rebuilt already by the release build).
#
# Usage: bash scripts/release-publish.sh [VERSION]   (default: package.json's version)
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
V="${1:-$(node -p 'require("./package.json").version')}"
REL="dist/release"
TGZ="$REL/enclawed-crowdcode-$V.tgz"
ASSETS=(
  "CrowdCode-Setup-$V-windows-x64.exe" "CrowdCode-Setup-$V-windows-arm64.exe"
  "CrowdCode-$V-macos.dmg" "CrowdCode-$V-macos.zip"
  "crowdcode_${V}_amd64.deb" "crowdcode_${V}_arm64.deb" "CrowdCode-$V.apk" "SHA256SUMS"
)
# The Android app is optional: a release built where the Android build could not run (no Docker)
# goes out without it, said here; the phone app already installed keeps working.
if [ ! -f "$REL/CrowdCode-$V.apk" ]; then
  printf '  ! no CrowdCode-%s.apk in %s: this release goes out without the Android app\n' "$V" "$REL"
  ASSETS=("${ASSETS[@]/"CrowdCode-$V.apk"}")
  ASSETS=($(printf '%s\n' "${ASSETS[@]}" | grep -v '^$'))
fi
step() { printf '\n\033[1m● %s\033[0m\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
fail() { printf '  ✗ %s\n' "$*" >&2; exit 1; }

step "CrowdCode™ $V: checking the release files"
[ -f "$TGZ" ] || fail "$TGZ is missing (build the release first)"
[ -f "$REL/notes-$V.md" ] || fail "$REL/notes-$V.md is missing"
for a in "${ASSETS[@]}"; do [ -f "$REL/$a" ] || fail "$REL/$a is missing"; done
(cd "$REL" && grep -E "(-|_)$V(-|_|\.)" SHA256SUMS | sha256sum -c --quiet -) || fail "a file does not match SHA256SUMS"
ok "all files present and matching SHA256SUMS"
LOCAL_INTEGRITY="sha512-$(node -e 'process.stdout.write(require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "$TGZ")"

step "1/3 npm"
if [ "$(npm view "enclawed-crowdcode@$V" version 2>/dev/null || true)" = "$V" ]; then
  ok "npm has $V already: not published again"
else
  npm publish "$TGZ"
fi
NPM_INTEGRITY=""
for i in 1 2 3 4 5 6; do
  NPM_INTEGRITY="$(npm view "enclawed-crowdcode@$V" dist.integrity 2>/dev/null || true)"
  [ -n "$NPM_INTEGRITY" ] && break
  sleep 5
done
[ "$NPM_INTEGRITY" = "$LOCAL_INTEGRITY" ] || fail "npm's copy of $V ($NPM_INTEGRITY) is not the local one ($LOCAL_INTEGRITY)"
ok "npm's copy is the local one ($LOCAL_INTEGRITY)"

step "2/3 public source snapshot"
bash scripts/publish-public.sh || fail "the public snapshot step stopped (see above); when it was pushed anyway, finish with: bash scripts/release-github.sh $V"

step "3/3 public GitHub release"
bash scripts/release-github.sh "$V"

printf '\n\033[1mDone: CrowdCode™ %s is published.\033[0m Deploy the website (~/enclawed-enclaved/website) to update its download links.\n' "$V"
