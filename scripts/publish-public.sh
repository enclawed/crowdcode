#!/usr/bin/env bash
# Snapshot HEAD's tree to every public mirror as a single parentless commit
# "Snapshot <date>" on `main`, after removing every other branch on each
# mirror (tags are kept: they are permanent pins). The SAME snapshot commit
# is pushed to all mirrors, so they end up byte-identical. The private remote
# (`origin`, a *-private repository with the full history), the local working
# tree and HEAD are not touched.
#
# Public mirrors = every remote whose name matches `public-*`:
#   git remote add public-enclawed git@github.com:enclawed/crowdcode.git
#
# Usage: scripts/publish-public.sh [--yes | --check]
#   --yes    skip the interactive confirmation
#   --check  run every gate and build the snapshot tree, then stop (no push)
#
# Gates (any failure refuses): mirror URLs, clean tree pushed to origin,
# sensitive file names, secret-shaped text and hardware-internals text
# (enclawed-oss's own checkers, one definition for every public tree),
# private content (scripts/check-private-text.mjs), the npm package's file
# list, the test suite, and the dependency audit at zero vulnerabilities.
#
# Environment:
#   ENCLAWED_OSS_DIR  a clone of enclawed-oss (default ../enclawed-oss)
#   ENCLAWED_OSS_REF  the commit or branch its checkers are taken from (default main)
#
# Releases: the public npm publish and this script are run by the owner; see RELEASING.md.

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
APP_ROOT="$(pwd)"

# Removed from every snapshot (index only; the private repository keeps them).
SNAPSHOT_EXCLUDES=(internal .github/workflows .github/dependabot.yml)
# What the npm tarball may contain (package.json `files`, plus what npm always adds).
PACK_ALLOWED='^(package\.json|LICENSE|NOTICE|README\.md|DESIGN\.md|bin/crowdcode\.mjs|src/[A-Za-z0-9_.-]+\.mjs|src/web/(index\.html|app\.js|app\.css|markdown\.js|icon\.svg|manifest\.webmanifest|setup-view\.js|setup-view\.css|dialogs\.js|dialogs\.css)|scripts/(vllm-serve\.sh|airllm-serve\.py|crowdcode-train\.py|install\.sh|install\.ps1)|docs/guide/[0-9]{2}-[a-z-]+\.md|framework/([A-Za-z0-9_.-]+\.js|package\.json|source\.json|name-guard\.c|prebuilt/name-guard/linux-(x64|arm64)/name-guard))$'

mapfile -t PUBLIC_REMOTES < <(git remote | grep -E '^public-.+$' | sort)
if [ "${#PUBLIC_REMOTES[@]}" -eq 0 ]; then
  echo "error: no public mirror configured (need a remote named 'public-*')" >&2
  exit 1
fi

# This force-replaces every branch of each mirror with one orphan commit.
# Pointed at the wrong repository it would flatten the private history:
# refuse origin, any *-private repository, and anything outside enclawed/.
ORIGIN_URL=$(git remote get-url origin 2>/dev/null || echo "")
repo_of() { # owner/name from an ssh, https or ssh-alias GitHub URL
  echo "$1" | sed -E 's#^[a-z+]+://##; s#^git@##; s#^[^:/]+[:/]##; s#\.git$##; s#/$##'
}
for r in "${PUBLIC_REMOTES[@]}"; do
  url=$(git remote get-url "$r")
  repo=$(repo_of "$url")
  if [ -n "$ORIGIN_URL" ] && [ "$repo" = "$(repo_of "$ORIGIN_URL")" ]; then
    echo "REFUSING TO PUBLISH: $r points at origin ($url), the private source." >&2
    exit 1
  fi
  case "$repo" in
    *-private | */enclawed-enclaved | */*-enclaved)
      echo "REFUSING TO PUBLISH: $r points at $repo, which is private." >&2
      exit 1
      ;;
    enclawed/*) ;;
    *)
      echo "REFUSING TO PUBLISH: $r points at $repo, which is not an enclawed repository." >&2
      exit 1
      ;;
  esac
done

# A public snapshot is a copy of a RECORDED private commit, never of whatever
# is on disk: refuse a dirty tree and a HEAD that is not on origin yet.
if [ -n "$(git status --porcelain --untracked-files=normal)" ]; then
  echo "REFUSING TO PUBLISH: the working tree has uncommitted changes." >&2
  echo "  commit them and push to origin first; the snapshot is taken from HEAD." >&2
  git status --short | head -20 >&2
  exit 1
fi
git fetch -q origin
UPSTREAM=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)
if [ -z "$UPSTREAM" ] || [ "$(git rev-parse HEAD)" != "$(git rev-parse "$UPSTREAM")" ]; then
  echo "REFUSING TO PUBLISH: HEAD is not pushed to the private origin (upstream: ${UPSTREAM:-none})." >&2
  echo "  push first: git push origin HEAD" >&2
  exit 1
fi

SNAP_INDEX=$(mktemp -u)
TMP_FILES=()
cleanup() { rm -f "$SNAP_INDEX" "${TMP_FILES[@]}"; }
trap cleanup EXIT
GIT_INDEX_FILE="$SNAP_INDEX" git read-tree HEAD
GIT_INDEX_FILE="$SNAP_INDEX" git rm -r --cached --quiet --ignore-unmatch "${SNAPSHOT_EXCLUDES[@]}" >/dev/null 2>&1 || true
SNAP_FILES=$(GIT_INDEX_FILE="$SNAP_INDEX" git ls-files --cached)

# Filenames that look sensitive stop the publish.
SUSPECT=$(echo "$SNAP_FILES" \
  | grep -iE '(^|/)\.env($|\.[^e]|_)|\.pem$|\.key$|id_rsa|id_ed25519|\.netrc|\.p12$|\.pfx$|credentials\.json$' || true)
if [ -n "$SUSPECT" ]; then
  echo "REFUSING TO PUBLISH: sensitive-looking files are in the snapshot:" >&2
  echo "$SUSPECT" >&2
  exit 1
fi

# enclawed-oss's checkers, from a recorded commit of a clone (read with git show).
# Without ENCLAWED_OSS_DIR: the checkout named for the pinned Enclawed version when there is one.
PINNED_ENCLAWED=$(node -p 'require("./package.json").devDependencies.enclawed' 2>/dev/null || true)
if [ -z "${ENCLAWED_OSS_DIR:-}" ] && [ -n "$PINNED_ENCLAWED" ] && [ -f "$APP_ROOT/../enclawed-oss-$PINNED_ENCLAWED/src/framework.ts" ]; then
  export ENCLAWED_OSS_DIR="$APP_ROOT/../enclawed-oss-$PINNED_ENCLAWED"
fi
OSS_DIR="${ENCLAWED_OSS_DIR:-$APP_ROOT/../enclawed-oss}"
OSS_REF="${ENCLAWED_OSS_REF:-main}"
oss_checker() { # $1 = path in enclawed-oss, $2 = file to write it to
  if ! git -C "$OSS_DIR" show "${OSS_REF}:$1" >"$2" 2>/dev/null || [ ! -s "$2" ]; then
    echo "REFUSING TO PUBLISH: $1 is not in enclawed-oss ${OSS_REF} at $OSS_DIR (set ENCLAWED_OSS_DIR / ENCLAWED_OSS_REF)." >&2
    exit 1
  fi
}
SECRET_CHECK=$(mktemp --suffix=.mjs)
HW_CHECK=$(mktemp --suffix=.mjs)
TMP_FILES+=("$SECRET_CHECK" "$HW_CHECK")
oss_checker scripts/check-secret-text.mjs "$SECRET_CHECK"
oss_checker scripts/check-hardware-disclosure.mjs "$HW_CHECK"
OSS_AT=$(git -C "$OSS_DIR" rev-parse --short "${OSS_REF}^{commit}" 2>/dev/null || echo "?")

echo "checking the snapshot for secret-shaped text (enclawed-oss ${OSS_AT}) ..."
if ! echo "$SNAP_FILES" | node "$SECRET_CHECK"; then
  echo "REFUSING TO PUBLISH: secret-shaped text found." >&2
  exit 1
fi

echo "checking the snapshot for hardware internals (enclawed-oss ${OSS_AT}) ..."
if ! echo "$SNAP_FILES" | node "$HW_CHECK"; then
  echo "REFUSING TO PUBLISH: the snapshot may describe hardware internals." >&2
  exit 1
fi

echo "checking the snapshot for private content ..."
if ! echo "$SNAP_FILES" | node scripts/check-private-text.mjs; then
  echo "REFUSING TO PUBLISH: private content in the snapshot." >&2
  exit 1
fi

# The npm tarball ships runtime files only.
echo "checking the npm package's file list ..."
node scripts/build-framework.mjs >/tmp/crowdcode-pack-err.$$ 2>&1 || { echo "REFUSING TO PUBLISH: building Enclawed's framework failed:" >&2; cat /tmp/crowdcode-pack-err.$$ >&2; exit 1; }
if ! PACK_JSON=$(npm pack --dry-run --json 2>/tmp/crowdcode-pack-err.$$); then
  echo "REFUSING TO PUBLISH: 'npm pack' failed (it builds Enclawed's framework from enclawed-oss at the pinned version, $PINNED_ENCLAWED; set ENCLAWED_OSS_DIR to such a checkout):" >&2
  tail -5 /tmp/crowdcode-pack-err.$$ >&2
  rm -f /tmp/crowdcode-pack-err.$$
  exit 1
fi
rm -f /tmp/crowdcode-pack-err.$$
PACKED=$(printf '%s' "$PACK_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const f of JSON.parse(s)[0].files)console.log(f.path)})')
EXTRA=$(echo "$PACKED" | grep -vE "$PACK_ALLOWED" || true)
if [ -z "$PACKED" ] || [ -n "$EXTRA" ]; then
  echo "REFUSING TO PUBLISH: the npm package would ship files outside the runtime set:" >&2
  echo "${EXTRA:-(npm pack listed nothing)}" >&2
  exit 1
fi
echo "  ok ($(echo "$PACKED" | wc -l | tr -d ' ') files)"

# CrowdCode™ always ships on the newest Enclawed release: the pinned version
# (package.json, exact) must be npm's latest, and installed. Offline is a refusal.
echo "checking that Enclawed is the newest release ..."
ENCLAWED_PIN=$(node -p 'require("./package.json").devDependencies.enclawed')
ENCLAWED_LATEST=$(npm view enclawed version 2>/dev/null || echo "")
ENCLAWED_HERE=$(node -p 'require("./node_modules/enclawed/package.json").version' 2>/dev/null || echo "")
if [ -z "$ENCLAWED_LATEST" ] || [ "$ENCLAWED_PIN" != "$ENCLAWED_LATEST" ] || [ "$ENCLAWED_HERE" != "$ENCLAWED_LATEST" ]; then
  echo "REFUSING TO PUBLISH: Enclawed ${ENCLAWED_LATEST:-(npm could not be reached)} is the newest; package.json pins ${ENCLAWED_PIN}, ${ENCLAWED_HERE:-none} is installed." >&2
  echo "  upgrade: npm install --save-exact enclawed@latest, then npm test and npm run gates" >&2
  exit 1
fi
echo "  ok (enclawed ${ENCLAWED_LATEST})"

echo "running the test suite ..."
if ! npm test >/dev/null 2>&1; then
  echo "REFUSING TO PUBLISH: npm test fails." >&2
  exit 1
fi
echo "  ok"

# Dependency audit at zero, at every severity, for the full tree and the
# tree an `npm install enclawed-crowdcode` gets. Offline is a refusal.
if [ ! -f package-lock.json ]; then
  echo "REFUSING TO PUBLISH: no package-lock.json to audit." >&2
  exit 1
fi
echo "checking the dependency tree for known vulnerabilities ..."
# What a person installs (npm install enclawed-crowdcode, without dev dependencies) must be at
# zero, always. The full tree too, except findings that lie only inside the enclawed
# devDependency (the copy the tests run on, pinned by Enclawed's own shrinkwrap, which only an
# Enclawed release can move): those are named as a warning, never shipped.
if ! npm audit --omit=dev >/dev/null 2>&1; then
  echo "REFUSING TO PUBLISH: 'npm audit --omit=dev' (what a person installs) is not clean, or could not run." >&2
  npm audit --omit=dev 2>&1 | tail -20 >&2 || true
  exit 1
fi
if ! npm audit >/dev/null 2>&1; then
  if ! FULL=$(npm audit --json 2>/dev/null) && [ -z "$FULL" ]; then
    echo "REFUSING TO PUBLISH: 'npm audit' could not run." >&2
    exit 1
  fi
  if ! printf '%s' "$FULL" | node -e '
    let j = ""; process.stdin.on("data", (d) => (j += d)).on("end", () => {
      const v = Object.values(JSON.parse(j).vulnerabilities ?? {});
      const outside = v.filter((x) => !(x.nodes ?? []).length || (x.nodes ?? []).some((n) => n !== "node_modules/enclawed" && !n.startsWith("node_modules/enclawed/")));
      if (!v.length || outside.length) { console.error(outside.map((x) => x.name).join(", ") || "unreadable report"); process.exit(1); }
      console.log(v.map((x) => `${x.name} (${x.severity})`).join(", "));
    });' >/tmp/crowdcode-audit-dev.$$ 2>&1; then
    echo "REFUSING TO PUBLISH: 'npm audit' has findings outside the enclawed test copy: $(cat /tmp/crowdcode-audit-dev.$$)" >&2
    rm -f /tmp/crowdcode-audit-dev.$$
    exit 1
  fi
  echo "  WARNING: only inside the enclawed devDependency (not shipped; fixed by the next Enclawed release): $(cat /tmp/crowdcode-audit-dev.$$)"
  rm -f /tmp/crowdcode-audit-dev.$$
fi
echo "  ok (0 vulnerabilities in what a person installs)"

if [ "${1:-}" = "--check" ]; then
  echo
  echo "check only: every gate passed; snapshot tree $(GIT_INDEX_FILE="$SNAP_INDEX" git write-tree) of $(git rev-parse --short HEAD) (nothing pushed)"
  exit 0
fi

HEAD_SHA=$(git rev-parse --short HEAD)
BRANCH=$(git symbolic-ref --short HEAD 2>/dev/null || echo "(detached)")
echo
echo "About to publish one identical snapshot to ${#PUBLIC_REMOTES[@]} public mirror(s):"
for r in "${PUBLIC_REMOTES[@]}"; do
  echo "  - $r  ($(git remote get-url "$r"))"
done
echo "  source        : $BRANCH @ $HEAD_SHA (committed and pushed to origin)"
echo "  destination   : <remote>/main (force-replace, single parentless commit)"
echo

if [ "${1:-}" != "--yes" ]; then
  read -r -p "Proceed? [y/N] " ans
  case "$ans" in
    y | Y | yes | YES) ;;
    *)
      echo "aborted"
      exit 1
      ;;
  esac
fi

TREE=$(GIT_INDEX_FILE="$SNAP_INDEX" git write-tree)
COMMIT=$(git commit-tree "$TREE" -m "Snapshot $(date -u +%Y-%m-%d)")
echo "built snapshot commit $COMMIT (tree $TREE)"

for r in "${PUBLIC_REMOTES[@]}"; do
  echo "publishing to $r ..."
  git ls-remote --heads "$r" | awk '$2 != "refs/heads/main" {print $2}' | sed 's|^|:|' | xargs -r -n1 git push "$r"
  # Tags are never removed: they are permanent pins.
  git push "$r" "$COMMIT:refs/heads/main" --force
  echo "  $r/main -> $COMMIT"
done
echo
echo "done. all public mirrors -> $COMMIT"
