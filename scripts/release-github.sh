#!/usr/bin/env bash
# The public GitHub release of a built CrowdCode™ version (enclawed/crowdcode), with its
# installers: created when missing; when it exists, any installer it lacks is uploaded. Every file is
# checked against dist/release/SHA256SUMS first, and the release is checked afterwards.
#
# Usage: bash scripts/release-github.sh [VERSION]   (default: package.json's version)
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
V="${1:-$(node -p 'require("./package.json").version')}"
REL="dist/release"
REPO="enclawed/crowdcode"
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
ok() { printf '  ✓ %s\n' "$*"; }
fail() { printf '  ✗ %s\n' "$*" >&2; exit 1; }

printf '\033[1m● CrowdCode™ %s: the public GitHub release on %s\033[0m\n' "$V" "$REPO"
command -v gh >/dev/null || fail "the GitHub CLI (gh) is not installed"
[ -f "$REL/notes-$V.md" ] || fail "$REL/notes-$V.md is missing (build the release first)"
for a in "${ASSETS[@]}"; do [ -f "$REL/$a" ] || fail "$REL/$a is missing (build the release first)"; done
(cd "$REL" && grep -E "(-|_)$V(-|_|\.)" SHA256SUMS | sha256sum -c --quiet -) || fail "a file does not match SHA256SUMS"
ok "all files present and matching SHA256SUMS"

TOKEN="$(gh auth token --user enclawed 2>/dev/null || true)"
[ -n "$TOKEN" ] || fail "gh has no login for the enclawed account: run  gh auth login  and log in as enclawed"
export GH_TOKEN="$TOKEN"
gh api "repos/$REPO" -q .full_name >/dev/null 2>&1 || fail "the enclawed login cannot reach $REPO (gh auth refresh -h github.com, as enclawed)"
ok "logged in as enclawed, $REPO reachable"

cd "$REL"
if gh release view "v$V" -R "$REPO" >/dev/null 2>&1; then
  ok "v$V exists: uploading only what it lacks"
  HAVE="$(gh release view "v$V" -R "$REPO" --json assets -q '.assets[].name')"
  for a in "${ASSETS[@]}"; do
    grep -qxF "$a" <<<"$HAVE" || gh release upload "v$V" -R "$REPO" "$a"
  done
else
  gh release create "v$V" -R "$REPO" --target main --title "CrowdCode™ $V" -F "notes-$V.md" "${ASSETS[@]}"
fi

HAVE="$(gh release view "v$V" -R "$REPO" --json assets -q '.assets[].name')"
for a in "${ASSETS[@]}"; do grep -qxF "$a" <<<"$HAVE" || fail "the release lacks $a"; done
ok "v$V has all ${#ASSETS[@]} files: $(gh release view "v$V" -R "$REPO" --json url -q .url)"
