#!/usr/bin/env node
// Builds the CrowdCode™ desktop installers into dist/installers/:
//   CrowdCode-Setup-<v>-windows-x64.exe, CrowdCode-Setup-<v>-windows-arm64.exe
//   CrowdCode-<v>-macos.dmg   (CrowdCode.app, Apple silicon and Intel; needs xorrisofs and dmg)
//   CrowdCode-<v>-macos.zip   (the same app, zipped)
//   crowdcode_<v>_amd64.deb, crowdcode_<v>_arm64.deb
//   SHA256SUMS
//
//   node installer/build.mjs            build everything
//   node installer/build.mjs --only windows,macos,linux
//   node installer/build.mjs --icons    render the icons again (installer/icons/) first
//
// The Node.js every installer uses is the one running this build (process.version):
// its SHA256SUMS256.txt comes from nodejs.org, and the SHA-256 of each archive is written
// into the installers, which refuse a download that does not match. Downloads are cached
// in ~/.cache/crowdcode-build and checked against that file. postject (MIT), for the
// Windows program, is fetched into the same cache with `npm pack`.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { icnsFile, getSubsystem, iconGroup, replaceIcon, setSubsystem, stripSignature } from "./pe.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const CACHE = process.env.CROWDCODE_BUILD_CACHE || path.join(os.homedir(), ".cache", "crowdcode-build");
const WORK = path.join(ROOT, "build", "desktop");
const OUT = path.join(ROOT, "dist", "installers");
const ICONS = path.join(HERE, "icons");
const POSTJECT = "1.0.0-alpha.6";
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const NODE_DIST = "https://nodejs.org/dist";

export const FLAT_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
export const MAC_SIZES = [16, 32, 64, 128, 256, 512, 1024];

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const say = (s) => process.stdout.write(`${s}\n`);

// ---------------------------------------------------------------------------
// The launch scripts of macOS and Linux (bash; no binary, so nothing to sign)

/**
 * The script that gets Node.js (checked against the SHA-256 written in here) and starts
 * the app. os: "linux" | "macos"; hashes: { x64, arm64 } of node-<v>-<os>-<arch>.tar.gz.
 */
export function posixLauncherScript({ os: target, nodeVersion, hashes }) {
  const mac = target === "macos";
  const plat = mac ? "darwin" : "linux";
  for (const a of ["x64", "arm64"]) {
    if (!/^[0-9a-f]{64}$/.test(hashes[a] ?? "")) {
      throw new Error(`no SHA-256 for node ${nodeVersion} ${plat}-${a}`);
    }
  }
  return `#!/bin/bash
# Enclawed CrowdCode™: starts the CrowdCode™ app (installer/launcher.mjs) with its own
# Node.js ${nodeVersion}, downloaded from nodejs.org the first time and used only when its
# SHA-256 is the one written here when this installer was built. Made by installer/build.mjs.
set -u
NODE_VERSION="${nodeVersion}"
SHA_X64="${hashes.x64}"
SHA_ARM64="${hashes.arm64}"
${
  mac
    ? `HERE="$(cd "$(dirname "$0")/../Resources" && pwd)"
APP="\${CROWDCODE_APP_DIR:-$HOME/Library/Application Support/CrowdCode}"`
    : `HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
APP="\${CROWDCODE_APP_DIR:-\${XDG_DATA_HOME:-$HOME/.local/share}/crowdcode-app}"`
}
LAUNCHER="\${CROWDCODE_LAUNCHER:-$HERE/launcher.mjs}"
MIRROR="\${CROWDCODE_NODE_MIRROR:-${NODE_DIST}}"
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:\${PATH:-}"

${
  mac
    ? `osa() { /usr/bin/osascript - "$@" >/dev/null 2>&1; }
note() { [ -n "\${CROWDCODE_QUIET:-}" ] || osa "$1" <<'EOF'
on run argv
  display notification (item 1 of argv) with title "CrowdCode™"
end run
EOF
}
fail() {
  echo "crowdcode: $1" >&2
  echo "$(date -u +%FT%TZ) launch failed: $1" >>"$APP/launcher.log" 2>/dev/null
  [ -n "\${CROWDCODE_QUIET:-}" ] || osa "$1" <<'EOF'
on run argv
  display dialog (item 1 of argv) buttons {"OK"} default button "OK" with icon stop with title "CrowdCode™"
end run
EOF
  exit 1
}
sha256() { /usr/bin/shasum -a 256 "$1" | cut -d' ' -f1; }
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then ARCH=arm64; else ARCH=x64; fi`
    : `note() {
  [ -n "\${CROWDCODE_QUIET:-}" ] && return 0
  command -v notify-send >/dev/null 2>&1 && notify-send -a "CrowdCode™" -i crowdcode "CrowdCode™" "$1" >/dev/null 2>&1
  return 0
}
fail() {
  echo "crowdcode: $1" >&2
  echo "$(date -u +%FT%TZ) launch failed: $1" >>"$APP/launcher.log" 2>/dev/null
  if [ -z "\${CROWDCODE_QUIET:-}" ]; then
    if command -v zenity >/dev/null 2>&1; then zenity --error --title="CrowdCode™" --text="$1" >/dev/null 2>&1
    elif command -v kdialog >/dev/null 2>&1; then kdialog --title "CrowdCode™" --error "$1" >/dev/null 2>&1
    elif command -v notify-send >/dev/null 2>&1; then notify-send -u critical "CrowdCode™" "$1" >/dev/null 2>&1
    fi
  fi
  exit 1
}
sha256() { sha256sum "$1" | cut -d' ' -f1; }
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) fail "CrowdCode™ does not run on this processor ($(uname -m)) yet." ;;
esac`
}
if [ "$ARCH" = arm64 ]; then SHA="$SHA_ARM64"; else SHA="$SHA_X64"; fi

mkdir -p "$APP" || fail "Could not create CrowdCode™'s folder $APP."
NODE="$APP/node/bin/node"
WANT="$NODE_VERSION ${plat}-$ARCH $SHA"
if [ ! -x "$NODE" ] || [ "$(cat "$APP/node/crowdcode-node.txt" 2>/dev/null)" != "$WANT" ]; then
  note "Getting Node.js for CrowdCode™ (about 50 MB) …"
  NAME="node-$NODE_VERSION-${plat}-$ARCH.tar.gz"
  DL="$APP/download"
  rm -rf "$DL" && mkdir -p "$DL" || fail "Could not write to $APP."
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$DL/$NAME" "$MIRROR/$NODE_VERSION/$NAME" || fail "Could not download Node.js from $MIRROR. Check this computer's internet connection and try again."
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$DL/$NAME" "$MIRROR/$NODE_VERSION/$NAME" || fail "Could not download Node.js from $MIRROR. Check this computer's internet connection and try again."
  else
    fail "CrowdCode™ needs curl or wget to download Node.js."
  fi
  GOT="$(sha256 "$DL/$NAME")"
  if [ "$GOT" != "$SHA" ]; then
    rm -rf "$DL"
    fail "The Node.js download does not match its expected fingerprint, so it was not used (SHA-256 $GOT, expected $SHA). Try again later."
  fi
  rm -rf "$APP/node.partial" && mkdir -p "$APP/node.partial"
  tar -xzf "$DL/$NAME" -C "$APP/node.partial" --strip-components=1 || fail "Could not unpack Node.js into $APP."
  [ -x "$APP/node.partial/bin/node" ] || fail "The Node.js download has no node program."
  echo "$WANT" >"$APP/node.partial/crowdcode-node.txt"
  rm -rf "$APP/node.old"
  [ -d "$APP/node" ] && mv "$APP/node" "$APP/node.old"
  mv "$APP/node.partial" "$APP/node" || fail "Could not put Node.js in place in $APP."
  rm -rf "$APP/node.old" "$DL"
fi
[ -f "$LAUNCHER" ] || fail "The CrowdCode™ app is missing ($LAUNCHER). Install CrowdCode™ again."
cd "$APP" || exit 1
if [ -n "\${CROWDCODE_FOREGROUND:-}" ]; then
  exec "$NODE" "$LAUNCHER" "$@"
fi
nohup "$NODE" "$LAUNCHER" "$@" >>"$APP/launcher.log" 2>&1 </dev/null &
exit 0
`;
}

// ---------------------------------------------------------------------------
// Downloads, checked

async function fetchTo(url, file) {
  const r = await fetch(url);
  if (!r.ok) {
    throw new Error(`${url}: ${r.status}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, Buffer.from(await r.arrayBuffer()));
  fs.renameSync(`${file}.part`, file);
}

async function nodeSums(version) {
  const file = path.join(CACHE, `node-${version}`, "SHASUMS256.txt");
  if (!fs.existsSync(file)) {
    await fetchTo(`${NODE_DIST}/${version}/SHASUMS256.txt`, file);
  }
  const sums = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim());
    if (m) {
      sums[m[2]] = m[1];
    }
  }
  return sums;
}

/** A file of Node.js's release, from the cache or nodejs.org, checked against SHASUMS256.txt. */
async function nodeFile(version, name, sums) {
  const want = sums[name];
  if (!want) {
    throw new Error(`${name} is not in Node.js ${version}'s SHASUMS256.txt`);
  }
  const file = path.join(CACHE, `node-${version}`, name);
  if (!fs.existsSync(file) || sha256(fs.readFileSync(file)) !== want) {
    say(`  downloading ${name}`);
    await fetchTo(`${NODE_DIST}/${version}/${name}`, file);
  }
  const got = sha256(fs.readFileSync(file));
  if (got !== want) {
    fs.rmSync(file, { force: true });
    throw new Error(`${name}: SHA-256 ${got} is not the published ${want}`);
  }
  return file;
}

function postject() {
  const dir = path.join(CACHE, `postject-${POSTJECT}`);
  const api = path.join(dir, "package", "dist", "api.js");
  if (!fs.existsSync(api)) {
    fs.mkdirSync(dir, { recursive: true });
    const tgz = execFileSync("npm", ["pack", `postject@${POSTJECT}`, "--silent"], { cwd: dir, encoding: "utf8" }).trim().split("\n").pop();
    execFileSync("tar", ["-xzf", path.join(dir, tgz), "-C", dir]);
  }
  return createRequire(import.meta.url)(api);
}

// ---------------------------------------------------------------------------
// The app bundle (launcher.mjs with its page, the license and the version inside)

function bundleLauncher(version) {
  const page = path.join(HERE, "page");
  const files = {
    "index.html": fs.readFileSync(path.join(page, "index.html")),
    "app.css": fs.readFileSync(path.join(page, "app.css")),
    "app.js": fs.readFileSync(path.join(page, "app.js")),
    "icon.svg": fs.readFileSync(path.join(ROOT, "src", "web", "icon.svg")),
    // The model setup's view (the installed CrowdCode™'s own copy is served when there is one).
    "setup-view.js": fs.readFileSync(path.join(ROOT, "src", "web", "setup-view.js")),
    "setup-view.css": fs.readFileSync(path.join(ROOT, "src", "web", "setup-view.css")),
    LICENSE: fs.readFileSync(path.join(ROOT, "LICENSE")),
    NOTICE: fs.readFileSync(path.join(ROOT, "NOTICE")),
  };
  const data = { version, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.toString("base64")])) };
  const src = fs.readFileSync(path.join(HERE, "launcher.mjs"), "utf8");
  const marker = "/*CROWDCODE_BUNDLE*/ null";
  if (!src.includes(marker)) {
    throw new Error("launcher.mjs has no bundle marker");
  }
  return src.replace(marker, JSON.stringify(data));
}

// ---------------------------------------------------------------------------
// Icons

function iconSvg({ size, margin, radius }) {
  const mark = fs.readFileSync(path.join(ROOT, "src", "web", "icon.svg"), "utf8");
  const pathEl = /<path[\s\S]*?\/>/.exec(mark)[0];
  const body = 1024 - 2 * margin;
  const mh = body * 0.66;
  const mw = mh * (259.47 / 296.32);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#25395f"/><stop offset="1" stop-color="#0b1220"/></linearGradient></defs>
<rect x="${margin}" y="${margin}" width="${body}" height="${body}" rx="${radius}" fill="url(#g)"/>
<rect x="${margin + 3}" y="${margin + 3}" width="${body - 6}" height="${body - 6}" rx="${radius - 3}" fill="none" stroke="#4a6b96" stroke-opacity=".55" stroke-width="6"/>
<svg x="${(1024 - mw) / 2}" y="${(1024 - mh) / 2 + body * 0.01}" width="${mw}" height="${mh}" viewBox="0 0 259.47 296.32">${pathEl}</svg>
</svg>`;
}

async function renderIcons() {
  const require = createRequire(path.join(os.homedir(), ".ecw-rc", "node_modules", "_"));
  const { chromium } = require("playwright-core");
  const exe = [path.join(os.homedir(), ".cache", "ms-playwright", "chromium-1255", "chrome-linux64", "chrome")].find((f) => fs.existsSync(f));
  const browser = await chromium.launch({ executablePath: exe });
  try {
    const page = await browser.newPage();
    const shot = async (svg, size, file) => {
      await page.setViewportSize({ width: size, height: size });
      await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${svg}</body></html>`);
      fs.writeFileSync(file, await page.screenshot({ type: "png", omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } }));
    };
    fs.mkdirSync(ICONS, { recursive: true });
    for (const size of FLAT_SIZES) {
      await shot(iconSvg({ size, margin: 24, radius: 210 }), size, path.join(ICONS, `crowdcode-${size}.png`));
    }
    for (const size of MAC_SIZES) {
      // Apple's grid: the shape 824 of 1024, rounded 185.
      await shot(iconSvg({ size, margin: 100, radius: 185 }), size, path.join(ICONS, `macos-${size}.png`));
    }
    fs.writeFileSync(path.join(ICONS, "crowdcode.svg"), iconSvg({ size: 256, margin: 24, radius: 210 }).replace(/ width="256" height="256"/, ""));
  } finally {
    await browser.close();
  }
}

const icon = (name) => fs.readFileSync(path.join(ICONS, name));

// ---------------------------------------------------------------------------
// Windows

async function buildWindows({ version, nodeVersion, sums, launcher }) {
  const pj = postject();
  const dir = path.join(WORK, "windows");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const out = [];
  for (const arch of ["x64", "arm64"]) {
    const zipName = `node-${nodeVersion}-win-${arch}.zip`;
    if (!sums[zipName]) {
      throw new Error(`${zipName} is not in SHASUMS256.txt`);
    }
    const a = path.join(dir, arch);
    fs.mkdirSync(a, { recursive: true });
    fs.copyFileSync(path.join(HERE, "win-setup.cjs"), path.join(a, "win-setup.cjs"));
    fs.writeFileSync(path.join(a, "launcher.mjs"), launcher);
    fs.writeFileSync(path.join(a, "config.json"), JSON.stringify({ version, nodeVersion, arch, sha256: sums[zipName] }));
    // No snapshot and no code cache: the blob made here works in the Windows node.exe of the same version.
    fs.writeFileSync(
      path.join(a, "sea-config.json"),
      JSON.stringify({ main: "win-setup.cjs", output: "sea-prep.blob", disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, assets: { "launcher.mjs": "launcher.mjs", "config.json": "config.json" } }, null, 2),
    );
    execFileSync(process.execPath, ["--experimental-sea-config", "sea-config.json"], { cwd: a, stdio: "inherit" });
    const exe = await nodeFile(nodeVersion, `win-${arch}/node.exe`, sums);
    let buf = stripSignature(Buffer.from(fs.readFileSync(exe)));
    replaceIcon(
      buf,
      [16, 24, 32, 48, 64, 256].map((size) => ({ size, png: icon(`crowdcode-${size}.png`) })),
    );
    const name = `CrowdCode-Setup-${version}-windows-${arch}.exe`;
    const target = path.join(a, name);
    fs.writeFileSync(target, buf);
    await pj.inject(target, "NODE_SEA_BLOB", fs.readFileSync(path.join(a, "sea-prep.blob")), { sentinelFuse: SEA_FUSE, overwrite: true });
    // A window program: Windows opens no console for it.
    buf = fs.readFileSync(target);
    setSubsystem(buf, 2);
    if (getSubsystem(buf) !== 2 || !buf.includes(Buffer.from(`${SEA_FUSE}:1`))) {
      throw new Error(`${name}: the subsystem or the SEA fuse is not set`);
    }
    if (iconGroup(buf).length !== 6) {
      throw new Error(`${name}: the icon did not survive the injection`);
    }
    fs.writeFileSync(path.join(OUT, name), buf);
    out.push(name);
  }
  return out;
}

// ---------------------------------------------------------------------------
// macOS

function plist(version) {
  const e = (k, v) => `\t<key>${k}</key>\n\t<string>${v}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${[
  e("CFBundleDevelopmentRegion", "en"),
  e("CFBundleExecutable", "CrowdCode"),
  e("CFBundleIconFile", "CrowdCode"),
  e("CFBundleIdentifier", "com.enclawed.crowdcode"),
  e("CFBundleInfoDictionaryVersion", "6.0"),
  e("CFBundleName", "CrowdCode"),
  e("CFBundleDisplayName", "CrowdCode™"),
  e("CFBundlePackageType", "APPL"),
  e("CFBundleShortVersionString", version),
  e("CFBundleVersion", version),
  e("LSMinimumSystemVersion", "12.0"),
  e("LSApplicationCategoryType", "public.app-category.developer-tools"),
  e("NSHumanReadableCopyright", "Copyright © Enclawed, Inc. CrowdCode™ is a trademark of Enclawed, Inc."),
].join("\n")}
\t<key>NSHighResolutionCapable</key>
\t<true/>
</dict>
</plist>
`;
}

async function buildMac({ version, nodeVersion, sums, launcher }) {
  const dir = path.join(WORK, "macos");
  fs.rmSync(dir, { recursive: true, force: true });
  const app = path.join(dir, "CrowdCode.app", "Contents");
  fs.mkdirSync(path.join(app, "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(app, "Resources"), { recursive: true });
  fs.writeFileSync(path.join(app, "Info.plist"), plist(version));
  fs.writeFileSync(path.join(app, "PkgInfo"), "APPL????");
  const hashes = { x64: sums[`node-${nodeVersion}-darwin-x64.tar.gz`], arm64: sums[`node-${nodeVersion}-darwin-arm64.tar.gz`] };
  fs.writeFileSync(path.join(app, "MacOS", "CrowdCode"), posixLauncherScript({ os: "macos", nodeVersion, hashes }), { mode: 0o755 });
  fs.chmodSync(path.join(app, "MacOS", "CrowdCode"), 0o755);
  fs.writeFileSync(path.join(app, "Resources", "launcher.mjs"), launcher, { mode: 0o644 });
  fs.writeFileSync(path.join(app, "Resources", "CrowdCode.icns"), icnsFile(MAC_SIZES.map((size) => ({ size, png: icon(`macos-${size}.png`) }))));
  const name = `CrowdCode-${version}-macos.zip`;
  fs.rmSync(path.join(OUT, name), { force: true });
  execFileSync("zip", ["-q", "-r", "-X", "-y", path.join(OUT, name), "CrowdCode.app"], { cwd: dir });
  const dmg = buildDmg({ version, dir });
  return dmg ? [name, dmg] : [name];
}

/** The tool that turns a disk image into a .dmg (libdmg-hfsplus), on PATH or in ~/.local/bin. */
function findTool(name) {
  for (const d of [...(process.env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local", "bin")]) {
    const f = d && path.join(d, name);
    if (f && fs.existsSync(f)) {
      return f;
    }
  }
  return null;
}

// The .dmg: CrowdCode.app and a shortcut to Applications to drag it onto, in an ISO 9660
// image with Rock Ridge (keeps the launcher executable and the shortcut a link), made
// into a compressed .dmg by libdmg-hfsplus's dmg, as Bitcoin Core builds its own on Linux.
function buildDmg({ version, dir }) {
  const xorrisofs = findTool("xorrisofs");
  const dmg = findTool("dmg");
  if (!xorrisofs || !dmg) {
    say("  no .dmg: needs xorrisofs (apt install xorriso) and dmg (github.com/fanquake/libdmg-hfsplus)");
    return null;
  }
  const stage = path.join(dir, "dmg");
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage);
  fs.cpSync(path.join(dir, "CrowdCode.app"), path.join(stage, "CrowdCode.app"), { recursive: true });
  fs.symlinkSync("/Applications", path.join(stage, "Applications"));
  const iso = path.join(dir, "CrowdCode.iso");
  const name = `CrowdCode-${version}-macos.dmg`;
  fs.rmSync(path.join(OUT, name), { force: true });
  execFileSync(xorrisofs, ["-D", "-l", "-V", "CrowdCode", "-no-pad", "-r", "-dir-mode", "0755", "-o", iso, stage], { stdio: ["ignore", "ignore", "pipe"] });
  execFileSync(dmg, [iso, path.join(OUT, name)], { stdio: ["ignore", "ignore", "inherit"] });
  fs.rmSync(iso, { force: true });
  return name;
}

// ---------------------------------------------------------------------------
// Linux

function desktopEntry() {
  return `[Desktop Entry]
Type=Application
Name=CrowdCode™
GenericName=Coding agent
Comment=Enclawed CrowdCode™: a coding agent on your own models, every action checked by Enclawed
Exec=/opt/crowdcode/crowdcode-launcher
Icon=crowdcode
Terminal=false
Categories=Development;IDE;
Keywords=code;agent;AI;Enclawed;
StartupNotify=false
`;
}

function buildDeb({ version, nodeVersion, sums, launcher, debArch }) {
  const root = path.join(WORK, `deb-${debArch}`);
  fs.rmSync(root, { recursive: true, force: true });
  const mk = (p, data, mode = 0o644) => {
    const f = path.join(root, p);
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o755 });
    fs.writeFileSync(f, data);
    fs.chmodSync(f, mode);
  };
  const hashes = { x64: sums[`node-${nodeVersion}-linux-x64.tar.gz`], arm64: sums[`node-${nodeVersion}-linux-arm64.tar.gz`] };
  mk("opt/crowdcode/crowdcode-launcher", posixLauncherScript({ os: "linux", nodeVersion, hashes }), 0o755);
  mk("opt/crowdcode/launcher.mjs", launcher);
  mk("usr/share/applications/crowdcode.desktop", desktopEntry());
  mk("usr/share/icons/hicolor/scalable/apps/crowdcode.svg", icon("crowdcode.svg"));
  for (const s of [48, 128, 256]) {
    mk(`usr/share/icons/hicolor/${s}x${s}/apps/crowdcode.png`, icon(`crowdcode-${s}.png`));
  }
  mk("usr/share/doc/crowdcode/copyright", `Enclawed CrowdCode™\n\n${fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8")}\n\n${fs.readFileSync(path.join(ROOT, "NOTICE"), "utf8")}`);
  let kb = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
      } else {
        kb += Math.ceil(fs.statSync(p).size / 1024);
      }
    }
  };
  walk(root);
  mk(
    "DEBIAN/control",
    `Package: crowdcode
Version: ${version}
Architecture: ${debArch}
Maintainer: Enclawed, Inc. <support@enclawed.com>
Installed-Size: ${kb}
Depends: curl | wget, ca-certificates, xdg-utils
Recommends: zenity | kdialog
Section: devel
Priority: optional
Homepage: https://enclawed.com/crowdcode/
Description: Enclawed CrowdCode(TM) desktop app
 CrowdCode is a coding agent on AI models you host yourself; every action it
 takes on your files is checked first by the Enclawed engine. This package adds
 CrowdCode to the applications menu: it installs CrowdCode itself (from npm, with
 its own Node.js ${nodeVersion}) into your home folder, and opens your projects in
 the web browser. No terminal needed.
`,
  );
  mk("DEBIAN/postinst", "#!/bin/sh\nset -e\ncommand -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true\ncommand -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t /usr/share/icons/hicolor || true\nexit 0\n", 0o755);
  mk("DEBIAN/postrm", "#!/bin/sh\nset -e\ncommand -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true\nexit 0\n", 0o755);
  for (const d of execFileSync("find", [root, "-type", "d"], { encoding: "utf8" }).trim().split("\n")) {
    fs.chmodSync(d, 0o755);
  }
  const name = `crowdcode_${version}_${debArch}.deb`;
  execFileSync("dpkg-deb", ["--root-owner-group", "-Zxz", "--build", root, path.join(OUT, name)], { stdio: ["ignore", "ignore", "inherit"] });
  return name;
}

// ---------------------------------------------------------------------------

async function main(argv) {
  const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1].split(",") : ["windows", "macos", "linux"];
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  const nodeVersion = process.version;
  if (Number(nodeVersion.slice(1).split(".")[0]) < 22) {
    throw new Error(`build with Node.js 22 or newer (this is ${nodeVersion})`);
  }
  if (argv.includes("--icons") || !fs.existsSync(path.join(ICONS, "crowdcode-256.png"))) {
    say("rendering icons");
    await renderIcons();
  }
  fs.mkdirSync(WORK, { recursive: true });
  fs.mkdirSync(OUT, { recursive: true });
  const sums = await nodeSums(nodeVersion);
  const launcher = bundleLauncher(version);
  fs.writeFileSync(path.join(WORK, "launcher.mjs"), launcher);
  const made = [];
  if (only.includes("windows")) {
    say(`Windows (Node.js ${nodeVersion} single executable)`);
    made.push(...(await buildWindows({ version, nodeVersion, sums, launcher })));
  }
  if (only.includes("macos")) {
    say("macOS (CrowdCode.app)");
    made.push(...(await buildMac({ version, nodeVersion, sums, launcher })));
  }
  if (only.includes("linux")) {
    say("Linux (.deb)");
    for (const debArch of ["amd64", "arm64"]) {
      made.push(buildDeb({ version, nodeVersion, sums, launcher, debArch }));
    }
  }
  // SHA256SUMS of everything in the folder (earlier builds of other systems included).
  const all = fs.readdirSync(OUT).filter((f) => f !== "SHA256SUMS" && fs.statSync(path.join(OUT, f)).isFile()).sort();
  fs.writeFileSync(path.join(OUT, "SHA256SUMS"), all.map((f) => `${sha256(fs.readFileSync(path.join(OUT, f)))}  ${f}\n`).join(""));
  say("");
  for (const f of all) {
    const st = fs.statSync(path.join(OUT, f));
    say(`  ${f}  ${(st.size / 1048576).toFixed(1)} MB${made.includes(f) ? "" : "  (earlier build)"}`);
  }
  say(`\n  in ${path.relative(process.cwd(), OUT) || OUT}, with SHA256SUMS`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`build: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
