// The CrowdCode™ desktop app: what the downloaded installers (Windows, macOS, Linux)
// start with their own Node.js. No terminal: it serves a small page on this computer
// that installs CrowdCode™ from npm, keeps it up to date, and opens project folders,
// each one a `ccode web` session in the browser.
//
// Who can use the page (as src/web-server.mjs):
// - it listens on 127.0.0.1 only;
// - the address it opens carries a secret made at launch, traded for a cookie only this
//   page can read; every request without it is refused;
// - the Host header must name this server (no DNS rebinding), and every action (POST)
//   must come from this page (Origin, and the X-CrowdCode header).
//
// After the install, the page sets up a model too (no terminal at any point): the installed
// CrowdCode™ runs the setup as `ccode setup --events` (src/setup-events.mjs), this app
// passes its JSON events to the page and the person's answers back. Fixes are action ids
// with checked arguments, never shell strings.
//
// Node.js built-ins only: this file runs as it is, with no node_modules.

import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The page, the license and the installer's version, put in by installer/build.mjs.
const BUNDLED = /*CROWDCODE_BUNDLE*/ null;

export const PACKAGE = "enclawed-crowdcode";
export const REGISTRY_LATEST = `https://registry.npmjs.org/${PACKAGE}/latest`;
const COOKIE = "crowdcode_app";
const IDLE_MINUTES = 30;
const PAGE_GONE_MS = 90_000;
const EXPECTED_PACKAGES = 851;

// ---------------------------------------------------------------------------
// Where things are

/** The app's own folder (not the terminal installers' folders). */
export function appDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (env.CROWDCODE_APP_DIR) {
    return path.resolve(env.CROWDCODE_APP_DIR);
  }
  if (platform === "win32") {
    return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local"), "CrowdCode");
  }
  if (platform === "darwin") {
    return path.posix.join(home, "Library", "Application Support", "CrowdCode");
  }
  return path.posix.join(env.XDG_DATA_HOME || path.posix.join(home, ".local", "share"), "crowdcode-app");
}

/** npm's script next to a Node.js (the official archives' layout, then common system ones). */
export function npmCliFor(execPath = process.execPath, { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (env.CROWDCODE_NPM_CLI) {
    return env.CROWDCODE_NPM_CLI;
  }
  const p = platform === "win32" ? path.win32 : path.posix;
  const bin = p.dirname(execPath);
  const candidates =
    platform === "win32"
      ? [p.join(bin, "node_modules", "npm", "bin", "npm-cli.js")]
      : [p.join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), "/usr/lib/node_modules/npm/bin/npm-cli.js", "/usr/share/nodejs/npm/bin/npm-cli.js", "/usr/local/lib/node_modules/npm/bin/npm-cli.js", "/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js"];
  return candidates.find((c) => exists(c)) ?? candidates[0];
}

/**
 * The terminal commands for the app's CrowdCode™ (ccode and crowdcode): everything works from the
 * app alone, and the terminal too, with no second install. Each runs the version the app has now
 * (read from its "current" file at every start, so updates need nothing more) with the app's own
 * Node.js. macOS and Linux: ~/.local/bin, added to the shell's PATH (zsh, bash) when it is not on
 * it; Windows: <app folder>\bin, added to the user's PATH. A command of the same name that is not
 * the app's (an install.sh or npm copy) is left alone. Returns the folder, or null.
 */
export const APP_SHIM_MARK = "enclawed-crowdcode app shim";
export function installCommands({ dir, node = process.execPath, platform = process.platform, env = process.env, home = os.homedir(), setUserPath = null } = {}) {
  if (platform === "win32") {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    // Relative to the .cmd's own folder (%~dp0): no path outside ASCII is ever written into it.
    const nodeRel = path.relative(bin, node);
    const nodeRef = nodeRel.startsWith("..") && !path.isAbsolute(nodeRel) ? `%~dp0${nodeRel}` : `"${node}"`;
    for (const c of ["ccode", "crowdcode"]) {
      const f = path.join(bin, `${c}.cmd`);
      fs.writeFileSync(f, `@echo off\r\nrem ${APP_SHIM_MARK}\r\nset /p CCV=<"%~dp0..\\current"\r\n"${nodeRef.replace(/^"|"$/g, "")}" "%~dp0..\\versions\\%CCV%\\node_modules\\${PACKAGE}\\bin\\crowdcode.mjs" %*\r\n`, "ascii");
    }
    (setUserPath ?? addToWindowsPath)(bin);
    return bin;
  }
  const bin = env.CROWDCODE_BIN_DIR || path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const c of ["ccode", "crowdcode"]) {
    const f = path.join(bin, c);
    let mine = true;
    try {
      mine = fs.readFileSync(f, "utf8").includes(APP_SHIM_MARK);
    } catch {
      mine = true; // not there yet
    }
    if (!mine) {
      continue; // an install.sh or npm copy's command: theirs
    }
    const q = (p) => `'${String(p).replace(/'/g, "'\\''")}'`;
    fs.writeFileSync(f, `#!/bin/sh\n# ${APP_SHIM_MARK}: CrowdCode™ from the desktop app (${dir})\nV=$(head -n 1 ${q(path.join(dir, "current"))} 2>/dev/null)\n[ -n "$V" ] || { echo "CrowdCode™ is not installed yet: open the CrowdCode app" >&2; exit 1; }\nexec ${q(node)} ${q(path.join(dir, "versions"))}/"$V"/node_modules/${PACKAGE}/bin/crowdcode.mjs "$@"\n`, { mode: 0o755 });
  }
  addToShellPath(bin, { env, home });
  return bin;
}

const PATH_MARK = "# added by the Enclawed CrowdCode™ app";
function addToShellPath(bin, { env, home }) {
  if (String(env.PATH ?? "").split(":").includes(bin)) {
    return;
  }
  const shell = path.basename(env.SHELL || (process.platform === "darwin" ? "zsh" : "bash"));
  const rcs = shell === "zsh" ? [".zshrc"] : shell === "bash" ? (process.platform === "darwin" ? [".bash_profile", ".bashrc"] : [".bashrc"]) : [".profile"];
  const line = `${PATH_MARK}\nexport PATH="${bin}:$PATH"\n`;
  for (const rc of rcs) {
    const f = path.join(home, rc);
    let text = "";
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      text = "";
    }
    if (!text.includes(PATH_MARK) && !text.includes(`${bin}:`)) {
      fs.appendFileSync(f, `${text && !text.endsWith("\n") ? "\n" : ""}${line}`);
    }
  }
}

function addToWindowsPath(bin) {
  const ps = `$b = '${bin.replace(/'/g, "''")}'; $p = [Environment]::GetEnvironmentVariable('Path','User'); if (-not (($p -split ';') -contains $b)) { [Environment]::SetEnvironmentVariable('Path', ((@($b) + ($p -split ';' | Where-Object { $_ })) -join ';'), 'User') }`;
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, stdio: "ignore", timeout: 30_000 });
}

/** The `ccode web` address in what it printed (colors removed), or null. */
export function parseSessionUrl(text) {
  const plain = String(text ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const m = /CrowdCode™ in your browser: (\S+)/.exec(plain);
  return m ? m[1] : null;
}

/** -1, 0 or 1 for two versions like 1.0.10 and 1.0.9 (a pre-release comes before its release). */
export function compareVersions(a, b) {
  const split = (v) => {
    const [main, pre = ""] = String(v).replace(/^v/, "").split("-", 2);
    return { nums: main.split(".").map((n) => Number(n) || 0), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) {
      return d > 0 ? 1 : -1;
    }
  }
  if (x.pre === y.pre) {
    return 0;
  }
  if (!x.pre) {
    return 1;
  }
  if (!y.pre) {
    return -1;
  }
  return x.pre > y.pre ? 1 : -1;
}

/** The version inside an npm pack file (its package/package.json), read with no tools. */
export function versionOfPackageFile(file) {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  for (let off = 0; off + 512 <= tar.length; ) {
    const head = tar.subarray(off, off + 512);
    if (head.every((b) => b === 0)) {
      break;
    }
    const name = head.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = head.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(head.subarray(124, 136).toString("utf8").replace(/\0.*$/s, "").trim() || "0", 8);
    const full = prefix ? `${prefix}/${name}` : name;
    if (/^[^/]+\/package\.json$/.test(full)) {
      return JSON.parse(tar.subarray(off + 512, off + 512 + size).toString("utf8")).version;
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${file} has no package.json`);
}

// ---------------------------------------------------------------------------
// Small helpers

const same = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
};

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        // a cookie that isn't ours
      }
    }
  }
  return out;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Text without the secrets of addresses (?t=…). */
export function redact(text) {
  return String(text).replace(/([?&]t=)[^\s&#]+/g, "$1…");
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** Open `url` in the person's browser (as src/web-session.mjs; best effort). */
export function openBrowser(url, { platform = process.platform, env = process.env } = {}) {
  let wsl = false;
  if (platform === "linux") {
    try {
      wsl = Boolean(env.WSL_DISTRO_NAME) || /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
    } catch {
      wsl = Boolean(env.WSL_DISTRO_NAME);
    }
  }
  const [cmd, args] = platform === "darwin" ? ["open", [url]] : platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : wsl ? ["cmd.exe", ["/c", "start", '""', url.replace(/&/g, "^&")]] : ["xdg-open", [url]];
  try {
    const child = execFile(cmd, args, { windowsHide: true }, () => {});
    child.on("error", () => {});
    child.unref?.();
  } catch {
    // no browser to open
  }
}

function onPath(name, env = process.env) {
  for (const d of String(env.PATH ?? "").split(path.delimiter)) {
    if (d && fs.existsSync(path.join(d, name))) {
      return path.join(d, name);
    }
  }
  return null;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, encoding: "utf8", maxBuffer: 1 << 20, ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), missing: err?.code === "ENOENT" });
    });
  });
}

/**
 * The person picks a folder with the system's own dialog. Resolves to the folder, null
 * when they cancelled, or undefined when this system has no dialog to show (the page
 * then offers a text field).
 */
export async function pickFolder({ platform = process.platform, env = process.env } = {}) {
  if (platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "$owner = New-Object System.Windows.Forms.Form",
      "$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.WindowState = 'Minimized'",
      "$f = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$f.Description = 'Choose a project folder for CrowdCode' + [char]0x2122",
      "$f.ShowNewFolderButton = $true",
      "if ($f.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($f.SelectedPath) }",
    ].join("\n");
    const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
    if (r.missing) {
      return undefined;
    }
    return r.stdout.trim() || null;
  }
  if (platform === "darwin") {
    const r = await run("osascript", ["-e", 'POSIX path of (choose folder with prompt "Choose a project folder for CrowdCode™")']);
    if (r.missing) {
      return undefined;
    }
    return r.code === 0 ? r.stdout.trim().replace(/(.)\/$/, "$1") || null : null;
  }
  if (onPath("zenity", env)) {
    const r = await run("zenity", ["--file-selection", "--directory", "--title=Choose a project folder for CrowdCode™"]);
    return r.code === 0 ? r.stdout.trim() || null : null;
  }
  if (onPath("kdialog", env)) {
    const r = await run("kdialog", ["--getexistingdirectory", os.homedir(), "--title", "Choose a project folder for CrowdCode™"]);
    return r.code === 0 ? r.stdout.trim() || null : null;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The page's server

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };

export const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
  "Cache-Control": "no-store",
};

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * The page's server on 127.0.0.1. assets: { name: Buffer }; get/post: { name: async (json) => value }.
 * Resolves to { port, url, close() }.
 */
export async function startAppServer({ token, assets, get = {}, post = {}, onSeen = () => {}, log = () => {}, port = 0, asset = () => null }) {
  const hostsOk = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const send = (res, status, body, type = "application/json; charset=utf-8", extra = {}) => {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, ...extra });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const hostName = String(req.headers.host ?? "").replace(/:\d+$/, "");
      if (!hostsOk.has(hostName)) {
        return send(res, 421, { error: "this server answers only under its own address" });
      }
      // Whether this is the app (a second launch asks before sending the browser here).
      if (req.method === "GET" && url.pathname === "/ping") {
        return send(res, 200, { app: "crowdcode", pid: process.pid });
      }
      if (req.method === "GET" && url.pathname === "/" && url.searchParams.has("t")) {
        if (!same(url.searchParams.get("t"), token)) {
          return send(res, 403, "This address's secret is not this app's. Start CrowdCode™ again from its icon.", "text/plain; charset=utf-8");
        }
        return send(res, 303, "", "text/plain", { Location: "/", "Set-Cookie": `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict` });
      }
      if (!same(cookies(req)[COOKIE], token)) {
        if (url.pathname === "/") {
          return send(res, 401, "CrowdCode™: this page opens from the CrowdCode™ icon (its address carries a secret). Start CrowdCode™ again from its icon.", "text/plain; charset=utf-8");
        }
        return send(res, 401, { error: "not signed in" });
      }
      onSeen();
      if (req.method === "GET") {
        const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        if (Object.hasOwn(assets, name)) {
          return send(res, 200, asset(name) ?? assets[name], TYPES[path.extname(name)] ?? "application/octet-stream");
        }
        if (url.pathname.startsWith("/api/") && Object.hasOwn(get, url.pathname.slice(5))) {
          return send(res, 200, await get[url.pathname.slice(5)](url.searchParams));
        }
        return send(res, 404, { error: "not found" });
      }
      if (req.method !== "POST" || !url.pathname.startsWith("/api/")) {
        return send(res, 405, { error: "not allowed" });
      }
      const origin = req.headers.origin;
      if (origin) {
        let ok = false;
        try {
          ok = hostsOk.has(new URL(origin).hostname);
        } catch {
          ok = false;
        }
        if (!ok) {
          return send(res, 403, { error: "not from this page" });
        }
      }
      if (req.headers["x-crowdcode"] !== "1") {
        return send(res, 403, { error: "not from this page" });
      }
      const body = await readBody(req, 1 << 16);
      let json = {};
      try {
        json = body.length ? JSON.parse(body.toString("utf8")) : {};
      } catch {
        return send(res, 400, { error: "not JSON" });
      }
      const what = url.pathname.slice(5);
      if (!Object.hasOwn(post, what)) {
        return send(res, 404, { error: `no action ${what}` });
      }
      return send(res, 200, (await post[what](json ?? {})) ?? { ok: true });
    } catch (err) {
      log(`page: ${err.message}`);
      if (!res.headersSent) {
        send(res, err.status ?? 500, { error: err.message });
      } else {
        res.end();
      }
    }
    return undefined;
  });
  server.keepAliveTimeout = 5_000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const actual = server.address().port;
  return {
    port: actual,
    url: `http://127.0.0.1:${actual}/?t=${token}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// The model setup and fixes: run by the installed CrowdCode™, as JSON events

/** The fixes the page may run here (the rest open in the page), with each one's allowed arguments. */
export const FIXES = { "install-runtime": { engine: ["llama.cpp", "vllm", "airllm", "trainer"] }, "servers-stop": {}, "state-private": {} };

/**
 * The home page's dialogs (Second factor, Enclaweder, Dictation): jobs whose arguments go to the
 * installed CrowdCode™ as one JSON word, checked here and again there (fixes.mjs checkFix).
 */
const plain = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
export const JOBS = {
  enclaweder: {},
  voice: {},
  "shared-objects": {},
  "factor-add": { kind: (v) => v === "passkey" || v === "key", label: (v) => v === undefined || plain(v, 60) },
  "factor-scope": { scope: (v) => ["launch", "commands", "always", "undo"].includes(v), on: (v) => typeof v === "boolean" },
  "factor-remove": { id: (v) => plain(v, 200) },
};

/** What the home page's dialogs read (`ccode app-info NAME`). */
export const INFOS = ["factor", "enclaweder", "voice"];

/** A fix from the page, checked: the arguments for `ccode app-fix`. Throws (400) otherwise. */
export function fixArgs(fix) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  const action = String(fix?.action ?? "");
  const args = fix?.args ?? {};
  if (Object.hasOwn(JOBS, action)) {
    if (typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((k) => !Object.hasOwn(JOBS[action], k))) {
      throw bad("that fix takes other arguments");
    }
    for (const [k, ok] of Object.entries(JOBS[action])) {
      if (!ok(args[k])) {
        throw bad(`${action}: ${k} is not allowed`);
      }
    }
    return ["app-fix", action, JSON.stringify(args), "--events"];
  }
  if (!Object.hasOwn(FIXES, action)) {
    throw bad("no such fix");
  }
  if (typeof args !== "object" || Array.isArray(args) || Object.keys(args).some((k) => !Object.hasOwn(FIXES[action], k))) {
    throw bad("that fix takes other arguments");
  }
  const out = ["app-fix", action];
  for (const [k, allowed] of Object.entries(FIXES[action])) {
    if (!allowed.includes(args[k])) {
      throw bad(`${action}: ${k} is not allowed`);
    }
    out.push(args[k]);
  }
  return [...out, "--events"];
}

/**
 * The events of one setup or fix run, for the page: numbered, a step's progress kept as its
 * latest only, the open question and the end remembered. push(event); since(n) -> events after n.
 */
export function eventLog({ max = 4000 } = {}) {
  const events = [];
  let seq = 0;
  const j = {
    open: null,
    done: null,
    get seq() {
      return seq;
    },
    push(ev) {
      const e = { ...ev, seq: ++seq };
      const last = events[events.length - 1];
      if (e.type === "progress" && last?.type === "progress" && last.step === e.step) {
        events[events.length - 1] = e;
      } else {
        events.push(e);
      }
      if (e.type === "question") {
        j.open = e.id;
      } else if (e.type === "done") {
        j.done = e;
        j.open = null;
      }
      if (events.length > max) {
        const i = events.findIndex((x) => x.type === "log" || x.type === "progress");
        events.splice(i >= 0 ? i : 0, 1);
      }
      return e;
    },
    since: (n) => events.filter((e) => e.seq > n),
    all: () => events.slice(),
  };
  return j;
}

// ---------------------------------------------------------------------------
// The page's files, the license

function loadAssets() {
  if (BUNDLED) {
    const out = {};
    for (const [k, v] of Object.entries(BUNDLED.files)) {
      out[k] = Buffer.from(v, "base64");
    }
    return out;
  }
  const page = path.join(HERE, "page");
  return {
    "index.html": fs.readFileSync(path.join(page, "index.html")),
    "app.css": fs.readFileSync(path.join(page, "app.css")),
    "app.js": fs.readFileSync(path.join(page, "app.js")),
    "icon.svg": fs.readFileSync(path.join(HERE, "..", "src", "web", "icon.svg")),
    "setup-view.js": fs.readFileSync(path.join(HERE, "..", "src", "web", "setup-view.js")),
    "setup-view.css": fs.readFileSync(path.join(HERE, "..", "src", "web", "setup-view.css")),
    LICENSE: fs.readFileSync(path.join(HERE, "..", "LICENSE")),
    NOTICE: fs.readFileSync(path.join(HERE, "..", "NOTICE")),
  };
}

// ---------------------------------------------------------------------------
// The app

/** The single-instance lock: { pid, port, token } of the running app, or null. */
async function runningInstance(lockFile) {
  const lock = readJson(lockFile, null);
  if (!lock || !pidAlive(lock.pid) || lock.pid === process.pid) {
    return null;
  }
  try {
    const r = await fetch(`http://127.0.0.1:${lock.port}/ping`, { signal: AbortSignal.timeout(2000) });
    const j = await r.json();
    return j?.app === "crowdcode" && j.pid === lock.pid ? lock : null;
  } catch {
    return null;
  }
}

export async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout } = {}) {
  const noBrowser = argv.includes("--no-browser") || Boolean(env.CROWDCODE_NO_BROWSER);
  const dir = appDir({ env });
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, "launcher.log");
  try {
    if (fs.statSync(logFile).size > 5 << 20) {
      fs.renameSync(logFile, `${logFile}.1`);
    }
  } catch {
    // no log yet
  }
  const log = (line) => {
    try {
      // Session addresses carry their secret: never in the log.
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${redact(line).replace(/\n+$/, "")}\n`, { mode: 0o600 });
    } catch {
      // nowhere to log
    }
  };
  const show = (url) => {
    if (noBrowser) {
      stdout.write(`CrowdCode™ app: ${url}\n`);
    } else {
      openBrowser(url, { env });
    }
  };

  // One app at a time: a second launch sends the browser to the first.
  const lockFile = path.join(dir, "launcher.lock");
  const other = await runningInstance(lockFile);
  if (other) {
    log(`already running (pid ${other.pid}): opening its page`);
    show(`http://127.0.0.1:${other.port}/?t=${other.token}`);
    return 0;
  }

  const assets = loadAssets();
  const installerVersion = BUNDLED?.version ?? readJson(path.join(HERE, "..", "package.json"), {}).version ?? "dev";
  const token = randomBytes(24).toString("base64url");
  const settingsFile = path.join(dir, "settings.json");
  const projectsFile = path.join(dir, "projects.json");
  const settings = readJson(settingsFile, {});
  let projects = readJson(projectsFile, []);
  const saveProjects = () => writeJson(projectsFile, projects);
  const currentFile = path.join(dir, "current");
  const versionsDir = path.join(dir, "versions");
  const nodeDir = path.dirname(process.execPath);

  const installed = () => {
    try {
      const v = fs.readFileSync(currentFile, "utf8").trim();
      return v && fs.existsSync(path.join(versionsDir, v, "node_modules", PACKAGE, "bin", "crowdcode.mjs")) ? v : null;
    } catch {
      return null;
    }
  };

  let lastSeen = Date.now();
  let latest = null;
  let latestError = null;
  const install = { running: false, phase: "", target: null, lines: [], fetched: 0, checked: 0, done: false, ok: null, report: "", error: "", seen: true };
  const sessions = new Map(); // id -> { id, dir, lan, url, child, started, version }
  let nextId = 1;

  const childEnv = () => {
    const e = { ...env, NO_COLOR: "1", FORCE_COLOR: "0" };
    delete e.CROWDCODE_NO_BROWSER;
    delete e.CROWDCODE_APP_DIR;
    delete e.CROWDCODE_QUIET_INSTALL;
    delete e.CROWDCODE_NO_SHORTCUT;
    const key = Object.keys(e).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    e[key] = [nodeDir, e[key]].filter(Boolean).join(path.delimiter);
    return e;
  };

  async function checkLatest() {
    try {
      if (env.CROWDCODE_PACKAGE) {
        latest = versionOfPackageFile(env.CROWDCODE_PACKAGE);
      } else {
        const r = await fetch(env.CROWDCODE_REGISTRY_LATEST || REGISTRY_LATEST, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
        if (!r.ok) {
          throw new Error(`the npm registry answered ${r.status}`);
        }
        latest = (await r.json()).version;
      }
      latestError = null;
    } catch (err) {
      latestError = String(err?.message ?? err);
      log(`latest version: ${latestError}`);
    }
    return latest;
  }

  const pushLine = (line) => {
    const t = String(line).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").trimEnd();
    if (!t.trim()) {
      return;
    }
    if (/http fetch GET \d+ \S+\.tgz/.test(t)) {
      install.fetched += 1;
    } else if (/http fetch GET/.test(t)) {
      install.checked += 1;
    }
    install.lines.push(t.length > 300 ? `${t.slice(0, 300)}…` : t);
    if (install.lines.length > 200) {
      install.lines.splice(0, install.lines.length - 200);
    }
  };

  /** Run node with args; lines of output to the install log; resolves to { code, out }. */
  const runNode = (args, { detached = false, collect = false } = {}) =>
    new Promise((resolve) => {
      // CROWDCODE_REPORT_STDOUT: the install report comes to the output (1.0.4 and newer), never to a terminal.
      const child = spawn(process.execPath, args, { env: { ...childEnv(), CROWDCODE_REPORT_STDOUT: "1" }, cwd: dir, windowsHide: true, detached, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      const feed = (which) => {
        let buf = "";
        return (chunk) => {
          const s = chunk.toString("utf8");
          if (collect) {
            if (which === "out") {
              out += s;
            } else {
              err += s;
            }
            return;
          }
          buf += s;
          const parts = buf.split(/\r?\n/);
          buf = parts.pop();
          for (const p of parts) {
            pushLine(p);
            log(`npm: ${p}`);
          }
        };
      };
      child.stdout.on("data", feed("out"));
      child.stderr.on("data", feed("err"));
      child.on("error", (e) => resolve({ code: 1, out, err: `${err}${e.message}` }));
      child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    });

  async function doInstall() {
    if (install.running) {
      return;
    }
    Object.assign(install, { running: true, phase: "Checking the latest version", lines: [], fetched: 0, checked: 0, done: false, ok: null, report: "", error: "", seen: false, target: null });
    const previous = installed();
    try {
      const v = await checkLatest();
      if (!v) {
        throw new Error(`could not find the latest CrowdCode™ (${latestError}). Check this computer's internet connection, then try again.`);
      }
      install.target = v;
      const final = path.join(versionsDir, v);
      const partial = path.join(versionsDir, `${v}.partial`);
      fs.mkdirSync(versionsDir, { recursive: true });
      // (A package file given for testing is always installed, even with the same version.)
      if (v !== previous || env.CROWDCODE_PACKAGE || !fs.existsSync(path.join(final, "node_modules", PACKAGE, "bin", "crowdcode.mjs"))) {
        install.phase = `Downloading CrowdCode™ ${v} (about 1.4 GB; this takes a few minutes)`;
        fs.rmSync(partial, { recursive: true, force: true });
        fs.mkdirSync(partial, { recursive: true });
        const spec = env.CROWDCODE_PACKAGE ? path.resolve(env.CROWDCODE_PACKAGE) : `${PACKAGE}@${v}`;
        const npmArgs = [npmCliFor(process.execPath, { env }), "install", "--prefix", partial, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier", "--loglevel=http", spec];
        log(`install: node ${npmArgs.join(" ")}`);
        const r = await runNode(npmArgs);
        if (r.code !== 0) {
          throw new Error(`npm could not install CrowdCode™ ${v} (exit ${r.code}). The last lines of its output are above; check the internet connection and try again.`);
        }
        install.phase = "Putting it in place";
        await renameRetry(partial, final);
      }
      install.phase = "Checking the install";
      const postinstall = path.join(final, "node_modules", PACKAGE, "src", "postinstall.mjs");
      // A child with no terminal (its own session on Linux and macOS, no console on Windows),
      // so the report comes to its output instead of a terminal nobody sees.
      const rep = await runNode([postinstall, "--installer"], { detached: true, collect: true });
      install.report = (rep.out.trim() ? rep.out : rep.err).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "") || (rep.code === 0 ? `CrowdCode™ ${v} is installed.` : `CrowdCode™ ${v}'s checks failed (exit ${rep.code}).`);
      if (rep.code !== 0) {
        install.ok = false;
        install.error = previous ? `CrowdCode™ ${v} did not pass its checks; ${previous} stays installed.` : `CrowdCode™ ${v} did not pass its checks.`;
        if (v !== previous) {
          fs.rmSync(final, { recursive: true, force: true });
        }
      } else {
        writeTextAtomic(currentFile, `${v}\n`);
        // One CrowdCode™ installed: earlier versions go (those running stay until next time).
        delete settings.previous;
        writeJson(settingsFile, settings);
        pruneVersions(v, null);
        // The terminal commands too: the app's CrowdCode™ works from a terminal with no second install.
        try {
          installCommands({ dir, env });
        } catch (err) {
          log(`ccode command not made: ${err.message}`);
        }
        install.ok = true;
        refreshModel();
      }
    } catch (err) {
      install.ok = false;
      install.error = String(err?.message ?? err);
      log(`install failed: ${install.error}`);
    } finally {
      install.running = false;
      install.done = true;
      install.phase = install.ok ? "Done" : "Not installed";
    }
  }

  function writeTextAtomic(file, text) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  }

  async function renameRetry(from, to) {
    fs.rmSync(to, { recursive: true, force: true });
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(from, to);
        return;
      } catch (err) {
        // Windows: a virus scanner may hold a file for a moment.
        if (i >= 10) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  function pruneVersions(keep, previous) {
    const inUse = new Set([...sessions.values()].map((s) => s.version));
    let entries = [];
    try {
      entries = fs.readdirSync(versionsDir);
    } catch {
      return;
    }
    for (const e of entries) {
      if (e === keep || e === previous || inUse.has(e)) {
        continue;
      }
      try {
        fs.rmSync(path.join(versionsDir, e), { recursive: true, force: true });
      } catch (err) {
        log(`could not remove ${e}: ${err.message}`);
      }
    }
  }

  const sessionList = () => [...sessions.values()].map((s) => ({ id: s.id, dir: s.dir, name: path.basename(s.dir) || s.dir, lan: s.lan, url: s.url, started: s.started, version: s.version }));

  function remember(dirPath, lan) {
    const old = projects.find((p) => p.dir === dirPath);
    projects = [{ dir: dirPath, lan: lan ?? old?.lan ?? false, last: new Date().toISOString() }, ...projects.filter((p) => p.dir !== dirPath)].slice(0, 30);
    saveProjects();
  }

  async function openProject({ dir: wanted, lan }) {
    const v = installed();
    if (!v) {
      throw Object.assign(new Error("CrowdCode™ is not installed yet"), { status: 409 });
    }
    let d = String(wanted ?? "").trim();
    if (!d) {
      throw Object.assign(new Error("no folder given"), { status: 400 });
    }
    if (d === "~" || d.startsWith("~/") || d.startsWith("~\\")) {
      d = path.join(os.homedir(), d.slice(1));
    }
    d = path.resolve(d);
    let st;
    try {
      st = fs.statSync(d);
    } catch {
      throw Object.assign(new Error(`there is no folder ${d}`), { status: 400 });
    }
    if (!st.isDirectory()) {
      throw Object.assign(new Error(`${d} is a file, not a folder`), { status: 400 });
    }
    const existing = [...sessions.values()].find((s) => s.dir === d);
    if (existing?.url) {
      remember(d, lan);
      if (!noBrowser) {
        openBrowser(existing.url, { env });
      }
      return { ok: true, id: existing.id, url: existing.url, already: true };
    }
    const useLan = lan === undefined ? Boolean(projects.find((p) => p.dir === d)?.lan) : Boolean(lan);
    remember(d, useLan);
    const bin = path.join(versionsDir, v, "node_modules", PACKAGE, "bin", "crowdcode.mjs");
    const args = [bin, "web", "--project", d, "--no-open", ...(useLan ? ["--lan"] : []), ...(env.CROWDCODE_SESSION_ARGS ? env.CROWDCODE_SESSION_ARGS.split(" ").filter(Boolean) : [])];
    log(`session: node ${args.join(" ")}`);
    // CROWDCODE_GUI: the session's page shows fixes as buttons and runs the model setup in the page.
    const child = spawn(process.execPath, args, { cwd: d, env: guiEnv(), windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const id = String(nextId++);
    const s = { id, dir: d, lan: useLan, url: null, child, started: new Date().toISOString(), version: v, tail: [] };
    sessions.set(id, s);
    const name = path.basename(d);
    return await new Promise((resolve, reject) => {
      let text = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(Object.assign(new Error(`CrowdCode™ did not start in ${name} within 2 minutes; see ${logFile}`), { status: 504 }));
        }
      }, 120_000);
      const onData = (which) => (chunk) => {
        const str = chunk.toString("utf8");
        for (const l of str.split(/\r?\n/)) {
          if (l.trim()) {
            log(`[${name} ${which}] ${l}`);
            s.tail.push(l.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ""));
          }
        }
        if (s.tail.length > 30) {
          s.tail.splice(0, s.tail.length - 30);
        }
        if (which === "out" && !s.url) {
          text += str;
          const url = parseSessionUrl(text);
          if (url) {
            s.url = url;
            text = "";
            if (!noBrowser) {
              openBrowser(url, { env });
            }
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve({ ok: true, id, url });
            }
          }
        }
      };
      child.stdout.on("data", onData("out"));
      child.stderr.on("data", onData("err"));
      child.on("error", (err) => {
        sessions.delete(id);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(Object.assign(new Error(`could not start CrowdCode™: ${err.message}`), { status: 500 }));
        }
      });
      child.on("close", (code) => {
        sessions.delete(id);
        log(`session ${name} ended (exit ${code})`);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const why = s.tail.filter((l) => l.trim()).slice(-8).join("\n");
          reject(Object.assign(new Error(`CrowdCode™ stopped in ${name} before its page was ready (exit ${code})${why ? `:\n${why}` : ""}`), { status: 500 }));
        }
      });
    });
  }

  function closeSession(s) {
    try {
      s.child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }

  let server = null;
  let quitting = false;
  async function quit(code = 0) {
    if (quitting) {
      return;
    }
    quitting = true;
    log("quitting");
    const children = [...sessions.values()];
    for (const s of children) {
      closeSession(s);
    }
    if (job && !job.exited) {
      job.child.kill("SIGTERM");
    }
    // Give them a moment to close cleanly, then make sure.
    await Promise.race([Promise.all(children.map((s) => new Promise((r) => (s.child.exitCode !== null || s.child.signalCode ? r() : s.child.once("close", r))))), new Promise((r) => setTimeout(r, 5000))]);
    for (const s of children) {
      try {
        if (s.child.exitCode === null) {
          s.child.kill("SIGKILL");
        }
      } catch {
        // gone
      }
    }
    // Then no model server CrowdCode™ started stays in memory: those no live session uses are
    // stopped (a session killed above may not have finished stopping its own).
    const v = installed();
    if (v) {
      const bin = path.join(versionsDir, v, "node_modules", PACKAGE, "bin", "crowdcode.mjs");
      if (fs.existsSync(bin)) {
        await Promise.race([runNode([bin, "servers", "stop"], { collect: true }), new Promise((r) => setTimeout(r, 30_000))]);
      }
    }
    try {
      if (readJson(lockFile, {}).pid === process.pid) {
        fs.rmSync(lockFile, { force: true });
      }
    } catch {
      // gone
    }
    await server?.close();
    process.exitCode = code;
    setTimeout(() => process.exit(code), 100).unref();
  }

  async function uninstall({ removeData = false } = {}) {
    log(`uninstall${removeData ? " (with settings, history and models)" : ""}`);
    if (process.platform === "win32") {
      // CrowdCode.exe removes its Start menu entry, its Apps entry and this folder once this app has stopped.
      const exe = path.join(dir, "CrowdCode.exe");
      if (fs.existsSync(exe)) {
        const c = spawn(exe, ["--uninstall", "--yes", "--from-app", ...(removeData ? ["--remove-data"] : []), ...(env.CROWDCODE_NO_SHORTCUT ? ["--no-shortcut"] : [])], { detached: true, windowsHide: true, stdio: "ignore" });
        c.unref();
      }
      setTimeout(() => quit(0), 300);
      return { ok: true, removed: dir };
    }
    // macOS and Linux: everything CrowdCode™ installed (the app's folder, the runtimes and the
    // install.sh copy in ~/.local/share/crowdcode, the vLLM environment, the ccode commands it
    // made), and with removeData its settings, history and the models it downloaded. Never a project.
    const home = os.homedir();
    const program = [dir, path.join(home, ".local", "share", "crowdcode"), path.join(home, "crowdcode-vllm")];
    const configDir = env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, "crowdcode") : path.join(home, ".config", "crowdcode");
    const data = [configDir, path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "crowdcode")];
    let modelsDir = path.join(home, "models");
    try {
      const c = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
      if (typeof c.modelsDir === "string") {
        modelsDir = path.resolve(c.modelsDir.replace(/^~(?=$|\/)/, home));
      }
      for (const s of c.servers ?? []) {
        const m = typeof s?.model === "string" ? path.resolve(s.model) : null;
        if (m && m.startsWith(modelsDir + path.sep)) {
          data.push(path.join(modelsDir, path.relative(modelsDir, m).split(path.sep)[0]));
        }
      }
    } catch {
      // no settings
    }
    setTimeout(async () => {
      await quit(0);
      for (const c of ["ccode", "crowdcode"]) {
        const f = path.join(env.CROWDCODE_BIN_DIR || path.join(home, ".local", "bin"), c);
        try {
          const t = fs.readFileSync(f, "utf8");
          if (t.includes("# enclawed-crowdcode shim") || t.includes(APP_SHIM_MARK)) {
            fs.rmSync(f, { force: true });
          }
        } catch {
          // not there, or not ours
        }
      }
      for (const f of [...program, ...(removeData ? data : [])]) {
        try {
          fs.rmSync(f, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch {
          // what is left is removed by the next uninstall
        }
      }
      try {
        if (removeData && fs.readdirSync(modelsDir).length === 0) {
          fs.rmdirSync(modelsDir);
        }
      } catch {
        // not empty, or not there
      }
    }, 300);
    return { ok: true, removed: dir };
  }

  // ---- the model setup, its fixes, and what is set up (run by the installed CrowdCode™) ----
  const pkgDir = () => {
    const v = installed();
    return v ? path.join(versionsDir, v, "node_modules", PACKAGE) : null;
  };
  const guiEnv = () => ({ ...childEnv(), CROWDCODE_GUI: "1" });
  let job = null; // { id, kind, child, log: eventLog() }
  let jobId = 0;

  function startJob(kind, fix = null) {
    if (job && !job.log.done) {
      throw Object.assign(new Error("a setup is already running"), { status: 409 });
    }
    const dirP = pkgDir();
    if (!dirP) {
      throw Object.assign(new Error("CrowdCode™ is not installed yet"), { status: 409 });
    }
    const words = kind === "setup" ? ["setup", "--events"] : fixArgs(fix);
    const args = [path.join(dirP, "bin", "crowdcode.mjs"), ...words];
    log(`setup: node ${args.join(" ")}`);
    const child = spawn(process.execPath, args, { cwd: os.homedir(), env: guiEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const j = { id: ++jobId, kind, fix, child, log: eventLog(), tail: [] };
    job = j;
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const l of lines) {
        if (!l.trim()) {
          continue;
        }
        let ev = null;
        try {
          ev = JSON.parse(l);
        } catch {
          ev = null;
        }
        if (ev && typeof ev.type === "string") {
          if (ev.type === "step" || ev.type === "done") {
            log(`setup ${ev.type}: ${ev.id ?? ""} ${ev.state ?? (ev.ok ? "ok" : "failed")} ${String(ev.detail ?? ev.reason ?? ev.text ?? "").slice(0, 300)}`);
          }
          j.log.push(ev);
        } else {
          j.log.push({ type: "log", step: null, text: l.slice(0, 400) });
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      for (const l of chunk.toString("utf8").split(/\r?\n/)) {
        if (l.trim()) {
          j.tail.push(l);
          log(`setup stderr: ${l}`);
        }
      }
      j.tail.splice(0, Math.max(0, j.tail.length - 12));
    });
    child.stdin.on("error", () => {});
    child.on("error", (err) => j.log.push({ type: "done", ok: false, text: `could not start CrowdCode™'s setup: ${err.message}` }));
    child.on("close", (code) => {
      if (!j.log.done) {
        j.log.push({ type: "done", ok: false, text: `CrowdCode™'s setup stopped unexpectedly (exit ${code}).${j.tail.length ? ` ${j.tail.slice(-4).join(" ").slice(0, 600)}` : ""}` });
      }
      j.exited = true;
      refreshModel();
    });
    return { ok: true, job: j.id };
  }

  /** Run the installed CrowdCode™ with `words` and read the JSON it prints. */
  async function cliJson(words, timeoutMs = 120_000) {
    const dirP = pkgDir();
    if (!dirP) {
      return null;
    }
    const r = await run(process.execPath, [path.join(dirP, "bin", "crowdcode.mjs"), ...words], { env: guiEnv(), cwd: os.homedir(), timeout: timeoutMs, maxBuffer: 8 << 20 });
    const line = r.stdout.trim().split("\n").reverse().find((l) => l.trim().startsWith("{"));
    if (!line) {
      throw new Error(`CrowdCode™ did not answer (${words.join(" ")}): ${(r.stderr || r.stdout).trim().slice(-400)}`);
    }
    return JSON.parse(line);
  }

  let model = { known: false, configured: false, servers: [] };
  let modelAt = 0;
  async function refreshModel() {
    modelAt = Date.now();
    try {
      const st = await cliJson(["setup", "--status"], 30_000);
      model = st ? { known: true, ...st } : { known: false, configured: false, servers: [] };
    } catch (err) {
      log(`model status: ${err.message}`);
    }
    return model;
  }

  const get = {
    async setup(params) {
      if (!job) {
        return { job: null };
      }
      const since = Number(params?.get?.("since")) || 0;
      return { job: job.id, kind: job.kind, fix: job.fix, running: !job.exited, open: job.log.open, done: job.log.done, seq: job.log.seq, events: job.log.since(since) };
    },
    async state() {
      const v = installed();
      return {
        appDir: dir,
        installerVersion,
        platform: process.platform,
        agreed: Boolean(settings.agreed),
        setupSkipped: Boolean(settings.setupSkipped),
        installed: v,
        latest,
        latestError,
        updateAvailable: Boolean(v && latest && compareVersions(latest, v) > 0),
        install: { running: install.running, phase: install.phase, target: install.target, lines: install.lines.slice(-14), fetched: install.fetched, checked: install.checked, expected: EXPECTED_PACKAGES, done: install.done, ok: install.ok, report: install.report, error: install.error, seen: install.seen },
        projects,
        sessions: sessionList(),
        model,
        setupRunning: Boolean(job && !job.log.done),
        settingsDir: path.join(os.homedir(), ".config", "crowdcode"),
      };
    },
    async license() {
      return { license: assets.LICENSE?.toString("utf8") ?? "", notice: assets.NOTICE?.toString("utf8") ?? "" };
    },
  };
  const post = {
    async setupStart({ kind, fix }) {
      if (kind !== "setup" && kind !== "fix") {
        throw Object.assign(new Error("kind must be setup or fix"), { status: 400 });
      }
      return startJob(kind, kind === "fix" ? fix : null);
    },
    async setupAnswer({ job: id, question, value }) {
      if (!job || job.id !== id || job.exited) {
        throw Object.assign(new Error("that setup has finished"), { status: 409 });
      }
      if (!question || job.log.open !== question) {
        throw Object.assign(new Error("that question is not open"), { status: 409 });
      }
      job.log.open = null;
      job.child.stdin.write(`${JSON.stringify({ id: question, value: value ?? null })}\n`);
      return { ok: true };
    },
    async setupCancel() {
      if (job && !job.exited) {
        job.child.kill("SIGTERM");
      }
      return { ok: true };
    },
    async skipSetup() {
      settings.setupSkipped = new Date().toISOString();
      writeJson(settingsFile, settings);
      return { ok: true };
    },
    async model() {
      return refreshModel();
    },
    async doctor() {
      return (await cliJson(["doctor", "--json"], 120_000)) ?? { checks: [] };
    },
    /** What a home dialog shows (Second factor, Enclaweder, Dictation): the installed CrowdCode™'s app-info. */
    async info({ name }) {
      if (!INFOS.includes(name)) {
        throw Object.assign(new Error("no such information"), { status: 400 });
      }
      const r = await cliJson(["app-info", name], 60_000);
      if (!r) {
        throw Object.assign(new Error("CrowdCode™ is not installed yet"), { status: 409 });
      }
      if (r.error) {
        throw Object.assign(new Error(r.error), { status: 502 });
      }
      return r;
    },
    async heartbeat() {
      return { ok: true };
    },
    async agree() {
      settings.agreed = new Date().toISOString();
      writeJson(settingsFile, settings);
      return { ok: true };
    },
    async install() {
      if (!settings.agreed) {
        throw Object.assign(new Error("agree to the license first"), { status: 409 });
      }
      doInstall();
      return { ok: true };
    },
    async seen() {
      install.seen = true;
      return { ok: true };
    },
    async checkUpdate() {
      await checkLatest();
      return get.state();
    },
    async pick() {
      const d = await pickFolder({ env });
      return d === undefined ? { ok: false, noDialog: true } : { ok: true, dir: d };
    },
    open: (j) => openProject(j),
    async project({ dir: d, lan }) {
      const p = projects.find((x) => x.dir === d);
      if (p) {
        p.lan = Boolean(lan);
        saveProjects();
      }
      return { ok: Boolean(p) };
    },
    async forget({ dir: d }) {
      projects = projects.filter((p) => p.dir !== d);
      saveProjects();
      return { ok: true };
    },
    async close({ id }) {
      const s = sessions.get(String(id));
      if (s) {
        closeSession(s);
      }
      return { ok: Boolean(s) };
    },
    async uninstall(json) {
      return uninstall({ removeData: json?.removeData === true });
    },
    async quit() {
      setTimeout(() => quit(0), 200);
      return { ok: true };
    },
  };

  // The setup's view as the installed CrowdCode™ draws it (it speaks the same events).
  const asset = (name) => {
    if (name !== "setup-view.js" && name !== "setup-view.css") {
      return null;
    }
    const dirP = pkgDir();
    try {
      return dirP ? fs.readFileSync(path.join(dirP, "src", "web", name)) : null;
    } catch {
      return null;
    }
  };
  // An install from an app version before the ccode command existed: the command is made now.
  if (installed()) {
    try {
      installCommands({ dir, env });
    } catch (err) {
      log(`ccode command not made: ${err.message}`);
    }
  }
  server = await startAppServer({ token, assets, get, post, asset, onSeen: () => (lastSeen = Date.now()), log });
  writeJson(lockFile, { pid: process.pid, port: server.port, token });
  log(`CrowdCode™ app ${installerVersion} on port ${server.port} (pid ${process.pid}, Node.js ${process.version}, folder ${dir})`);
  checkLatest();
  if (installed()) {
    refreshModel();
  }
  const recheck = setInterval(checkLatest, 6 * 3600_000);
  recheck.unref();

  // Quits by itself after a while with no session running and no page open.
  const idleMinutes = Number(env.CROWDCODE_IDLE_MINUTES) || IDLE_MINUTES;
  let idleSince = null;
  const idle = setInterval(() => {
    const busy = sessions.size > 0 || install.running || Boolean(job && !job.exited) || Date.now() - lastSeen < Math.min(PAGE_GONE_MS, idleMinutes * 60_000);
    idleSince = busy ? null : idleSince ?? Date.now();
    if (idleSince && Date.now() - idleSince >= idleMinutes * 60_000) {
      log("nothing running and no page open: quitting");
      quit(0);
    }
  }, Math.min(30_000, idleMinutes * 30_000));
  idle.unref?.();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => quit(0));
  }
  show(server.url);
  return await new Promise(() => {}); // runs until quit()
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    try {
      fs.appendFileSync(path.join(appDir(), "launcher.log"), `${new Date().toISOString()} failed: ${err?.stack ?? err}\n`);
    } catch {
      // nowhere to log
    }
    process.stderr.write(`crowdcode app: ${err?.message ?? err}\n`);
    process.exit(1);
  });
}
