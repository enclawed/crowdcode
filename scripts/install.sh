#!/usr/bin/env bash
# Enclawed CrowdCode™ installer for Linux, macOS, WSL, Android (Termux) and iOS/iPadOS (iSH).
#
#   bash scripts/install.sh              install (from this checkout, or from npm)
#   bash scripts/install.sh --from FILE  install from an npm pack tarball or a checkout
#   bash scripts/install.sh --version V  install that version from npm (what npx hands over)
#   bash scripts/install.sh uninstall    remove CrowdCode™ (your settings and history stay)
#   bash scripts/install.sh --check      say what would happen, change nothing
#
# Options: --yes (no questions: yes to each, also to removing earlier
#          installations, for quiet and batch installs), --no-path (leave the shell's PATH alone),
#          --no-setup (don't offer `ccode setup`), --force (replace a `ccode`
#          that isn't CrowdCode™'s).
#
# What it does, without sudo:
#   - checks Node.js 22 or newer and npm; without them, offers to install
#     Node.js 22 for CrowdCode™ only (nodejs.org's build, SHA-256 pinned here,
#     in ~/.local/share/crowdcode/node), or says how to install it;
#   - installs into ~/.local/share/crowdcode/versions/<version> (npm, with
#     install scripts off), then points ~/.local/share/crowdcode/current at it;
#   - creates the commands `ccode` and `crowdcode` in ~/.local/bin (never
#     overwriting a command that isn't CrowdCode™'s);
#   - offers to add ~/.local/bin to PATH in your shell's start file;
#   - asks before removing each earlier installation of CrowdCode™ (npm
#     install -g in any prefix or nvm's Node.js, an earlier run of this script);
#     one only an administrator can change is listed with the command instead;
#   - offers to run `ccode setup` (where the models run).
set -euo pipefail

PREFIX="${CROWDCODE_PREFIX:-$HOME/.local/share/crowdcode}"
BIN_DIR="${CROWDCODE_BIN_DIR:-$HOME/.local/bin}"
NPM_PACKAGE="enclawed-crowdcode"
MARK="# enclawed-crowdcode shim"
PATH_MARK="# added by the Enclawed CrowdCode™ installer"

ACTION=install FROM="" PIN="" YES=0 NO_PATH=0 NO_SETUP=0 FORCE=0 CHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    install|uninstall) ACTION=$1 ;;
    --from) FROM="${2:?--from needs a file or folder}"; shift ;;
    --version) PIN="${2:?--version needs a version}"; shift ;;
    --yes|-y) YES=1 ;;
    --no-path) NO_PATH=1 ;;
    --no-setup) NO_SETUP=1 ;;
    --force) FORCE=1 ;;
    --check) CHECK=1 ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "install.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

# ---- looks ----
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  B=$'\e[38;2;74;107;150m' C=$'\e[38;2;143;179;224m' W=$'\e[1m' D=$'\e[2m' G=$'\e[32m' R=$'\e[31m' Z=$'\e[0m'
else
  B="" C="" W="" D="" G="" R="" Z=""
fi
banner() {
  cat <<EOF
${B}    ▄▄▄▄███████▄▄▄▄${Z}
${B}██▀█▀█████████████▀█▀██${Z}
${B}█▀   ███▀▄▄▄▄▄▀███   ▀█${Z}
${B}█   ▄█▀▀ ▀▀▀▀▀ ▀▀█▄   █${Z}     ${W}Enclawed CrowdCode™ installer${Z}
${B}█  ▄██  ${C}●  ●  ●${B}  ██▄  █${Z}     ${D}a coding agent on your own models,${Z}
${B}▀█  ██    ${W}</>${Z}${B}    ██  █▀${Z}     ${D}every tool call decided by Enclawed${Z}
${B} ▀█▄ ▀█▄▄▄▄▄▄▄▄▄█▀ ▄█▀${Z}
${B}   ▀█▄▄▀███████▀▄▄█▀${Z}
${B}      ▀▀█▄▄▄▄▄█▀▀${Z}
${B}          ▀▀▀${Z}
EOF
}
step() { printf '%s\n' "${C}●${Z} $*"; }
ok() { printf '%s\n' "  ${G}✓${Z} $*"; }
fail() { printf '%s\n' "  ${R}✗${Z} $*" >&2; exit 1; }
ask() { # ask "question" default(y|n)
  local q=$1 d=$2 a
  if [ $YES -eq 1 ]; then [ "$d" = y ]; return; fi
  if [ ! -t 0 ]; then [ "$d" = y ]; return; fi
  read -r -p "  $q [$([ "$d" = y ] && echo Y/n || echo y/N)] " a || a=""
  a=${a:-$d}
  [[ $a =~ ^[Yy] ]]
}
run() { if [ $CHECK -eq 1 ]; then printf '%s\n' "  ${D}would run: $*${Z}"; else "$@"; fi; }

# ---- shell start file ----
rc_file() {
  case "$(basename "${SHELL:-bash}")" in
    zsh) echo "$HOME/.zshrc" ;;
    fish) echo "$HOME/.config/fish/config.fish" ;;
    bash) if [ "$(uname -s)" = Darwin ]; then echo "$HOME/.bash_profile"; else echo "$HOME/.bashrc"; fi ;;
    *) echo "$HOME/.profile" ;;
  esac
}

uninstall() {
  banner
  step "Removing Enclawed CrowdCode™"
  for c in ccode crowdcode; do
    if [ -f "$BIN_DIR/$c" ] && grep -q "$MARK" "$BIN_DIR/$c"; then run rm -f "$BIN_DIR/$c"; ok "removed $BIN_DIR/$c"; fi
  done
  if [ -d "$PREFIX" ]; then run rm -rf "$PREFIX"; ok "removed $PREFIX"; fi
  local rc; rc=$(rc_file)
  if [ -f "$rc" ] && grep -q "$PATH_MARK" "$rc"; then
    if [ $CHECK -eq 0 ]; then
      grep -v "$PATH_MARK" "$rc" > "$rc.crowdcode-tmp" && cat "$rc.crowdcode-tmp" > "$rc" && rm -f "$rc.crowdcode-tmp"
    fi
    ok "removed the PATH line from $rc"
  fi
  printf '%s\n' "  ${D}Your settings (~/.config/crowdcode) and history (~/.local/state/crowdcode) are kept; delete them yourself if you want them gone.${Z}"
}

if [ "$ACTION" = uninstall ]; then uninstall; exit 0; fi

banner
[ $CHECK -eq 1 ] && printf '%s\n' "  ${D}(check only: nothing will be changed)${Z}"

# ---- 1. system ----
step "Checking this computer"
OS=$(uname -s)
NODE_HOW="from https://nodejs.org (or your package manager)"
MOBILE=0
case "$OS" in
  Linux)
    if [ -n "${TERMUX_VERSION:-}" ] || [[ "${PREFIX:-}" == */com.termux/* ]]; then
      ok "Android (Termux; Enclawed asks about or refuses the commands it would run contained elsewhere)"; NODE_HOW="with: pkg install nodejs-lts"; MOBILE=1
    elif uname -r | grep -qi -- '-ish$' || [ -e /proc/ish ]; then
      ok "iOS/iPadOS (iSH; Enclawed asks about or refuses the commands it would run contained elsewhere)"; NODE_HOW="with: apk add nodejs npm (Alpine 3.21 or newer)"; MOBILE=1
    elif grep -qi microsoft /proc/version 2>/dev/null; then ok "Windows Subsystem for Linux"; else ok "Linux"; fi ;;
  Darwin) ok "macOS (tool commands that must run contained are refused there for now)" ;;
  *) fail "this installer is for Linux, macOS, WSL, Android (Termux) and iOS/iPadOS (iSH); on Windows use scripts/install.ps1" ;;
esac
# Node.js 22 or newer. When this computer has none (or an older one), the installer
# offers to install its own: the official nodejs.org build below, checked against the
# SHA-256 pinned here, in $PREFIX/node (no sudo; nothing else on the system changes).
NODE_PIN="22.22.1"
node_pinned_sum() {
  case "$1" in
    linux-x64) echo 07c8aafa60644fb81adefa1ee7da860eb1920851ffdc9a37020ab0be47fbc10e ;;
    linux-arm64) echo 1d1690e9aba47e887a275abc6d8f7317e571a0700deaef493f768377e99155f5 ;;
    darwin-x64) echo 07b13722d558790fca20bb1ecf61bde24b7a4863111f7be77fc57251a407359a ;;
    darwin-arm64) echo 679ad4966339e4ef4900f57996714864e4211b898825bb840c3086c419fbcef2 ;;
  esac
}
node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 22 ]; }
sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
install_private_node() {
  local plat arch sum url tmp
  case "$OS" in Linux) plat=linux ;; Darwin) plat=darwin ;; *) return 1 ;; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) return 1 ;; esac
  sum=$(node_pinned_sum "$plat-$arch")
  [ -n "$sum" ] || return 1
  if [ "$plat" = linux ] && ! ldd --version 2>&1 | grep -qiE 'glibc|gnu libc'; then return 1; fi
  url="https://nodejs.org/dist/v$NODE_PIN/node-v$NODE_PIN-$plat-$arch.tar.gz"
  if [ $CHECK -eq 1 ]; then ok "would install Node.js $NODE_PIN from $url into $PREFIX/node"; return 0; fi
  command -v curl >/dev/null 2>&1 || fail "curl is needed to download Node.js; or install Node.js 22 yourself: $NODE_HOW"
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/crowdcode-node.XXXXXX")
  printf '%s\n' "  downloading Node.js $NODE_PIN ($plat-$arch) from nodejs.org ..."
  curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/node.tar.gz" "$url" || { rm -rf "$tmp"; fail "could not download $url; check the connection, or install Node.js 22 yourself: $NODE_HOW"; }
  if [ "$(sha256_of "$tmp/node.tar.gz")" != "$sum" ]; then
    rm -rf "$tmp"; fail "the Node.js download does not match its pinned SHA-256; nothing was installed"
  fi
  mkdir -p "$PREFIX"
  rm -rf "$PREFIX/node.partial" && mkdir -p "$PREFIX/node.partial"
  tar -xzf "$tmp/node.tar.gz" -C "$PREFIX/node.partial" --strip-components=1
  rm -rf "$PREFIX/node" && mv "$PREFIX/node.partial" "$PREFIX/node"
  rm -rf "$tmp"
  export PATH="$PREFIX/node/bin:$PATH"
  PRIVATE_NODE="$PREFIX/node/bin/node"
  ok "Node.js $(node -v), CrowdCode™'s own, in $PREFIX/node (your system's Node.js is unchanged)"
}
PRIVATE_NODE=""
if [ -x "$PREFIX/node/bin/node" ] && ! node_ok; then
  # Installed by an earlier run of this installer.
  export PATH="$PREFIX/node/bin:$PATH"
  PRIVATE_NODE="$PREFIX/node/bin/node"
fi
if ! node_ok; then
  have=$(command -v node >/dev/null 2>&1 && node -v || echo "none")
  if [ $MOBILE -eq 1 ]; then
    fail "Node.js 22 or newer is needed (found: $have). Install it $NODE_HOW, then run this again."
  fi
  printf '%s\n' "  ${D}Node.js 22 or newer is needed; this computer has: $have${Z}"
  if ask "Install Node.js $NODE_PIN for CrowdCode™ only (from nodejs.org, checksum-verified, no sudo)?" y; then
    install_private_node || fail "no Node.js build for this computer ($OS $(uname -m)); install Node.js 22 or newer $NODE_HOW, then run this again"
  else
    fail "Node.js 22 or newer is needed. Install it without administrator rights with nvm: curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash && . ~/.nvm/nvm.sh && nvm install 22 (or $NODE_HOW), then run this again."
  fi
else
  ok "Node.js $(node -v)"
fi
command -v npm >/dev/null 2>&1 || fail "npm is missing (it comes with Node.js; get it $NODE_HOW)."
ok "npm $(npm -v)"
NODE_RUN=$([ -n "$PRIVATE_NODE" ] && echo "$PRIVATE_NODE" || echo node)

# ---- 2. what to install ----
# ---- prerequisites the models' runtimes need (Linux) ----
# llama.cpp's builds need the OpenMP runtime (libgomp.so.1), which a fresh WSL, a container or a
# minimal install lacks. Offered here, installed with the system's package manager on a yes
# (sudo asks for the password); without one, CrowdCode™ fetches it itself, into llama.cpp's own
# folder, when it installs llama.cpp (Debian and Ubuntu).
if [ "$OS" = Linux ] && [ $MOBILE -eq 0 ] && command -v ldconfig >/dev/null 2>&1 && ! ldconfig -p 2>/dev/null | grep -q 'libgomp\.so\.1'; then
  step "Prerequisites"
  PM=""; PKG=""
  for p in apt-get dnf yum zypper pacman apk; do command -v $p >/dev/null 2>&1 && { PM=$p; break; }; done
  case "$PM" in
    apt-get) PKG=libgomp1; INSTALL="apt-get install -y" ;;
    dnf|yum) PKG=libgomp; INSTALL="$PM install -y" ;;
    zypper) PKG=libgomp1; INSTALL="zypper --non-interactive install" ;;
    pacman) PKG=gcc-libs; INSTALL="pacman -S --noconfirm --needed" ;;
    apk) PKG=libgomp; INSTALL="apk add" ;;
  esac
  if [ -z "$PM" ]; then
    printf '%s\n' "  ${D}llama.cpp needs libgomp.so.1 (the OpenMP runtime), which this system lacks; install it with your package manager${Z}"
  else
    SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO=sudo
    yes_tty() { # a yes/no from the person even when this script is piped (curl … | bash)
      local a
      if [ $YES -eq 1 ]; then return 1; fi
      if [ -r /dev/tty ]; then read -r -p "  $1 [Y/n] " a </dev/tty || a=""; else return 1; fi
      [[ ${a:-y} =~ ^[Yy] ]]
    }
    if [ $CHECK -eq 1 ]; then
      printf '%s\n' "  ${D}would offer: $SUDO $INSTALL $PKG (llama.cpp needs libgomp.so.1)${Z}"
    elif yes_tty "llama.cpp needs libgomp.so.1, which this system lacks. Install $PKG now with $PM${SUDO:+ (sudo asks for your password)}?"; then
      if $SUDO $INSTALL $PKG </dev/tty; then ok "$PKG installed"; else printf '%s\n' "  ${D}$PM did not install $PKG; CrowdCode™ fetches libgomp itself when it installs llama.cpp${Z}"; fi
    elif [ $YES -eq 1 ] && [ -n "$SUDO" ] && sudo -n true 2>/dev/null && sudo -n $INSTALL $PKG >/dev/null 2>&1; then
      ok "$PKG installed (llama.cpp needs it)"
    elif [ $YES -eq 1 ] && [ -z "$SUDO" ] && $INSTALL $PKG >/dev/null 2>&1; then
      ok "$PKG installed (llama.cpp needs it)"
    else
      printf '%s\n' "  ${D}not installed now: CrowdCode™ fetches libgomp itself when it installs llama.cpp, or asks you then${Z}"
    fi
  fi
fi

step "Getting CrowdCode™"
# Piped from curl (curl … | bash) there is no script file: install from npm then.
HERE=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi
SRC=""
if [ -n "$FROM" ]; then
  SRC="$FROM"
elif [ -z "$PIN" ] && [ -n "$HERE" ] && [ -f "$HERE/../package.json" ] && grep -q "\"name\": \"$NPM_PACKAGE\"" "$HERE/../package.json"; then
  SRC="$(cd "$HERE/.." && pwd)"
fi
WORK=$(mktemp -d "${TMPDIR:-/tmp}/crowdcode-install.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
if [ -n "$SRC" ] && [ -d "$SRC" ]; then
  VERSION=$(node -p "require('$SRC/package.json').version")
  ok "from the folder $SRC (version $VERSION)"
  if [ $CHECK -eq 0 ]; then
    (cd "$SRC" && npm pack --silent --pack-destination "$WORK" >/dev/null)
  fi
  SPEC="$WORK/$NPM_PACKAGE-$VERSION.tgz"
elif [ -n "$SRC" ]; then
  [ -f "$SRC" ] || fail "$SRC does not exist"
  SPEC="$(cd "$(dirname "$SRC")" && pwd)/$(basename "$SRC")"
  VERSION=$(tar -xOzf "$SPEC" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).version')
  ok "from the package file $SPEC (version $VERSION)"
elif [ -n "$PIN" ]; then
  # A given version (npx enclawed-crowdcode hands over its own: npm's cache already holds it).
  printf '%s' "$PIN" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$' || fail "--version $PIN is not a version"
  VERSION="$PIN"
  SPEC="$NPM_PACKAGE@$VERSION"
  ok "from npm: $SPEC"
else
  VERSION=$(npm view "$NPM_PACKAGE" version 2>/dev/null) || fail "$NPM_PACKAGE is not on npm yet; run this script from a CrowdCode™ folder, or pass --from FILE"
  SPEC="$NPM_PACKAGE@$VERSION"
  ok "from npm: $SPEC"
fi

# ---- 3. install ----
step "Installing into $PREFIX"
DEST="$PREFIX/versions/$VERSION"
run mkdir -p "$PREFIX/versions"
if [ $CHECK -eq 0 ]; then
  rm -rf "$DEST.partial"
  mkdir -p "$DEST.partial"
  # Install scripts stay off: CrowdCode™ and Enclawed need none to run.
  # Android and iSH: one of Enclawed's dependencies (@lancedb/lancedb, a native
  # library its framework never loads) lists only computer platforms, which npm
  # refuses there; --force skips that platform check (install scripts stay off).
  npm install --prefix "$DEST.partial" --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error $([ "$MOBILE" = 1 ] && echo --force) "$SPEC" >/dev/null
  rm -rf "$DEST"
  mv "$DEST.partial" "$DEST"
  ln -sfn "$DEST" "$PREFIX/current.new" && mv -T "$PREFIX/current.new" "$PREFIX/current" 2>/dev/null || { rm -f "$PREFIX/current"; ln -s "$DEST" "$PREFIX/current"; rm -f "$PREFIX/current.new"; }
fi
ok "version $VERSION"
ENTRY="$PREFIX/current/node_modules/$NPM_PACKAGE/bin/crowdcode.mjs"

# ---- 4. commands ----
step "Creating the commands ccode and crowdcode in $BIN_DIR"
run mkdir -p "$BIN_DIR"
for c in ccode crowdcode; do
  target="$BIN_DIR/$c"
  if [ -e "$target" ] && ! grep -q "$MARK" "$target" 2>/dev/null && [ $FORCE -eq 0 ]; then
    fail "$target exists and is not CrowdCode™'s; move it away or run with --force"
  fi
  other=$(command -v "$c" 2>/dev/null || true)
  if [ -n "$other" ] && [ "$other" != "$target" ] && ! grep -q "$MARK" "$other" 2>/dev/null; then
    printf '%s\n' "  ${D}note: another $c is at $other; whichever comes first on PATH wins${Z}"
  fi
  if [ $CHECK -eq 0 ]; then
    cat > "$target" <<EOF
#!/bin/sh
$MARK (remove with: bash install.sh uninstall)
exec $NODE_RUN "$ENTRY" "\$@"
EOF
    chmod 755 "$target"
  fi
  ok "$c"
done

# ---- 5. PATH ----
case ":$PATH:" in
  *":$BIN_DIR:"*) ok "$BIN_DIR is on your PATH" ;;
  *)
    if [ $NO_PATH -eq 0 ]; then
      RC=$(rc_file)
      if ask "Add $BIN_DIR to your PATH (in $RC)?" y; then
        if [ $CHECK -eq 0 ]; then
          mkdir -p "$(dirname "$RC")"
          if [ "$(basename "$RC")" = config.fish ]; then
            printf '%s\n' "fish_add_path $BIN_DIR $PATH_MARK" >> "$RC"
          else
            printf '%s\n' "export PATH=\"$BIN_DIR:\$PATH\" $PATH_MARK" >> "$RC"
          fi
        fi
        ok "added; open a new terminal (or run: export PATH=\"$BIN_DIR:\$PATH\")"
      fi
    fi
    ;;
esac

# ---- 6. check ----
if [ $CHECK -eq 0 ]; then
  "$BIN_DIR/ccode" --version >/dev/null || fail "ccode does not start; see the messages above"
  ok "$("$BIN_DIR/ccode" --version) works"
fi

if [ $CHECK -eq 0 ]; then
  # The logo, the version installed, and the same checks as after npm install -g.
  $NODE_RUN "$PREFIX/current/node_modules/$NPM_PACKAGE/src/postinstall.mjs" --installer $([ "$YES" = 1 ] && echo --yes) || fail "a must-have is missing; see above"
fi
printf '%s\n' "${W}Done.${Z} Start it in any project folder with: ${W}ccode${Z}"

# ---- 7. models ----
# Setup follows the install whenever a person is at a terminal: also when this script is piped
# (curl … | bash) or started by npx with --yes, its answers read from the terminal itself.
# Not again when setup was done before (ccode setup changes it any time).
CONFIG_JSON="${CROWDCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/crowdcode}/config.json"
if [ $NO_SETUP -eq 0 ] && [ $CHECK -eq 0 ]; then
  if [ -s "$CONFIG_JSON" ] && grep -q '"servers"' "$CONFIG_JSON" 2>/dev/null; then
    printf '%s\n' "  ${D}Models are set up already ($CONFIG_JSON); ccode setup changes them.${Z}"
  elif [ -t 0 ]; then
    step "Setting up where the models run"
    "$BIN_DIR/ccode" setup || printf '%s\n' "  ${D}Setup stopped; run ccode setup to finish it.${Z}"
  elif { : </dev/tty; } 2>/dev/null; then
    step "Setting up where the models run"
    "$BIN_DIR/ccode" setup </dev/tty || printf '%s\n' "  ${D}Setup stopped; run ccode setup to finish it.${Z}"
  else
    printf '%s\n' "  ${D}No terminal to ask in: run ccode setup to choose where the models run.${Z}"
  fi
fi
