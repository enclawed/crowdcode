// After `npm install -g enclawed-crowdcode` (and the installer scripts): the logo,
// the version installed, and quick checks of what CrowdCode™ needs, each with what
// to do when it is missing. A missing must-have (Node.js 22, the Enclawed engine)
// fails the install with the reason; the rest are notes.
//
// npm 7 and newer hide what install scripts print unless they fail, so the report
// goes straight to the terminal (/dev/tty, or the console on Windows) when there is
// one. It reads nothing from the network. Once the checks pass, it removes older
// copies of CrowdCode™ that another way of installing left (retireOldCopies), so one
// CrowdCode™ is installed.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Where the person sees it: their terminal, even when npm keeps the script's output. */
function terminal() {
  // The desktop app reads the report from the output instead (CROWDCODE_REPORT_STDOUT).
  if (process.env.CROWDCODE_REPORT_STDOUT) {
    return { write: (s) => process.stdout.write(s), isTTY: false, close() {} };
  }
  for (const dev of process.platform === "win32" ? ["\\\\.\\CONOUT$"] : ["/dev/tty"]) {
    try {
      const fd = fs.openSync(dev, "w");
      return { write: (s) => fs.writeSync(fd, s), isTTY: true, close: () => fs.closeSync(fd) };
    } catch {
      // no terminal (CI, a container build)
    }
  }
  return { write: (s) => process.stdout.write(s), isTTY: Boolean(process.stdout.isTTY), close() {} };
}

/**
 * An earlier copy put there by CrowdCode™'s installer scripts (install.sh, install.ps1),
 * whose `ccode` would come before npm's on PATH. After `npm install -g`, it goes:
 * its two commands, each only when it carries the installer's mark, and its folder,
 * only when it holds nothing but the installer's versions and only when no running
 * program uses it (a session from it keeps working; the folder stays until next time).
 * Settings and history are shared and stay. Returns a check entry, or null when there
 * is none. There is no way to keep it: an old copy is an unpatched one.
 */
export function retireInstallerCopy({ env = process.env, platform = process.platform, home = os.homedir(), inUse = folderInUse, maxVersion = null, confirm = () => true } = {}) {
  const win = platform === "win32";
  const prefix = scriptPrefix({ env, platform, home });
  const bin = win ? path.join(prefix, "bin") : env.CROWDCODE_BIN_DIR || path.join(home, ".local", "bin");
  const mark = win ? "rem enclawed-crowdcode shim" : "# enclawed-crowdcode shim";
  const npmPrefix = env.npm_config_prefix ? path.resolve(env.npm_config_prefix) : null;
  if (npmPrefix && (npmPrefix === path.resolve(prefix) || npmPrefix.startsWith(path.resolve(prefix) + path.sep))) {
    return null; // npm itself installs there: nothing earlier to remove
  }
  const shims = (win ? ["ccode.cmd", "crowdcode.cmd"] : ["ccode", "crowdcode"]).map((c) => path.join(bin, c)).filter((f) => {
    try {
      return fs.readFileSync(f, "utf8").includes(mark);
    } catch {
      return false;
    }
  });
  let entries = [];
  try {
    entries = fs.readdirSync(prefix);
  } catch {
    entries = [];
  }
  const ours = entries.includes("versions") && entries.every((e) => ["versions", "current", "current.new", "bin"].includes(e));
  if (!shims.length && !ours) {
    return null;
  }
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(prefix, "current", "node_modules", "enclawed-crowdcode", "package.json"), "utf8")).version;
  } catch {
    version = null;
  }
  // From the desktop app (maxVersion): only an older copy goes; the app gives no ccode command, so the same version stays.
  if (maxVersion && version && compareVersions(version, maxVersion) >= 0) {
    return null;
  }
  const what = `the earlier install${version ? ` (${version})` : ""} by CrowdCode™'s installer`;
  const by = win ? `powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall` : `bash install.sh uninstall`;
  if (!confirm(`Remove ${what}, at ${ours ? prefix : shims.join(", ")}? [Y/n] `)) {
    return { level: "note", text: `${what} is kept, at ${ours ? prefix : shims.join(", ")}`, fix: `the shell may find its ccode first; remove it with: ${by}` };
  }
  try {
    for (const f of shims) {
      fs.rmSync(f, { force: true });
    }
    if (ours && inUse(prefix)) {
      return { level: "note", text: `removed the commands of ${what}; its folder ${prefix} stays while a CrowdCode™ session started from it is running`, fix: "it is removed the next time you install; your settings and history are kept" };
    }
    if (ours) {
      fs.rmSync(prefix, { recursive: true, force: true });
    }
    return { level: "ok", text: `removed ${what}, so the shell finds this one${win ? "" : " (in a terminal that was already open: hash -r)"}; your settings and history are kept` };
  } catch (err) {
    return { level: "note", text: `could not remove ${what} at ${prefix}: ${String(err?.message ?? err).split("\n")[0]}`, fix: `remove it with: ${by}` };
  }
}

/**
 * npm install -g into a prefix whose bin folder is not on PATH (a prefix set in ~/.npmrc,
 * say): the shell would not find ccode, and the installer scripts' commands just went.
 * Link ccode and crowdcode into ~/.local/bin (CROWDCODE_BIN_DIR) when that is on PATH,
 * pointing at npm's: the shell finds them at once, even where it remembered the old ones.
 * A file there is replaced only when it is a link to a CrowdCode™ command or missing.
 * Returns a check entry, or null.
 */
export function linkCommandsOnPath({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const prefix = env.npm_config_prefix;
  if (platform === "win32" || env.npm_config_global !== "true" || !prefix) {
    return null;
  }
  const npmBin = path.join(prefix, "bin");
  const dirs = String(env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.resolve(d));
  const target = path.resolve(env.CROWDCODE_BIN_DIR || path.join(home, ".local", "bin"));
  if (dirs.includes(path.resolve(npmBin)) || !dirs.includes(target) || !fs.existsSync(path.join(npmBin, "ccode"))) {
    return null;
  }
  const linked = [];
  for (const name of ["ccode", "crowdcode"]) {
    const f = path.join(target, name);
    let st = null;
    try {
      st = fs.lstatSync(f);
    } catch {
      st = null;
    }
    if (st && !(st.isSymbolicLink() && /enclawed-crowdcode|\/bin\/(ccode|crowdcode)$/.test(fs.readlinkSync(f)))) {
      continue; // someone else's file: left alone
    }
    try {
      fs.mkdirSync(target, { recursive: true });
      fs.rmSync(f, { force: true });
      fs.symlinkSync(path.join(npmBin, name), f);
      linked.push(name);
    } catch {
      // not writable: the note about PATH stays
    }
  }
  return linked.includes("ccode") ? { level: "ok", text: `linked ccode into ${target} (on your PATH), since npm's command folder ${npmBin} is not` } : null;
}

/** Where the installer scripts install (install.sh, install.ps1). */
export function scriptPrefix({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  return env.CROWDCODE_PREFIX || (platform === "win32" ? path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "CrowdCode") : path.join(home, ".local", "share", "crowdcode"));
}

/** The desktop app's folder (as installer/launcher.mjs's appDir). */
export function appFolder({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (env.CROWDCODE_APP_DIR) {
    return path.resolve(env.CROWDCODE_APP_DIR);
  }
  if (platform === "win32") {
    return path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "CrowdCode");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "CrowdCode");
  }
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "crowdcode-app");
}

/** -1, 0 or 1, by the numbers of two versions ("1.0.10" after "1.0.9"). */
export function compareVersions(a, b) {
  const pa = String(a).split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) {
      return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
    }
  }
  return 0;
}

/**
 * How this copy was installed, from where it is: "npm" (npm install -g), "script"
 * (install.sh, install.ps1: <prefix>/versions/<v>/node_modules/…), "app" (the desktop
 * app: <app folder>/versions/<v>/node_modules/…), or null (a project's dependency, a checkout).
 */
export function installKind({ root = ROOT, env = process.env, platform = process.platform, home = os.homedir(), argv = process.argv } = {}) {
  if (!argv.includes("--installer")) {
    return env.npm_config_global === "true" ? "npm" : null;
  }
  const r = path.resolve(root);
  const under = (dir) => r.startsWith(path.resolve(dir, "versions") + path.sep);
  if (under(scriptPrefix({ env, platform, home }))) {
    return "script";
  }
  if (under(appFolder({ env, platform, home }))) {
    return "app";
  }
  return null;
}

const versionOf = (pkgDir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version ?? null;
  } catch {
    return null;
  }
};

/**
 * Copies from `npm install -g enclawed-crowdcode` that the shell would find (their
 * `ccode` on PATH), other than this one: { pkg, version, bins }.
 */
export function npmCopies({ env = process.env, platform = process.platform, self = ROOT } = {}) {
  const win = platform === "win32";
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const found = new Map();
  for (const dir of String(env[pathKey] ?? "").split(win ? ";" : ":").filter(Boolean)) {
    for (const name of ["ccode", "crowdcode"]) {
      const f = path.join(dir, win ? `${name}.cmd` : name);
      let pkg = null;
      try {
        if (win) {
          if (/node_modules\\enclawed-crowdcode\\bin/.test(fs.readFileSync(f, "utf8"))) {
            pkg = path.join(dir, "node_modules", "enclawed-crowdcode");
          }
        } else {
          const m = /^(.*[/\\]node_modules[/\\]enclawed-crowdcode)[/\\]/.exec(fs.realpathSync(f));
          pkg = m ? m[1] : null;
        }
      } catch {
        pkg = null;
      }
      if (!pkg || path.resolve(pkg) === path.resolve(self) || !fs.existsSync(path.join(pkg, "package.json"))) {
        continue;
      }
      const e = found.get(pkg) ?? { pkg, version: versionOf(pkg), bins: [] };
      for (const b of win ? [name, `${name}.cmd`, `${name}.ps1`] : [name]) {
        const bf = path.join(dir, b);
        if (fs.existsSync(bf) && !e.bins.includes(bf)) {
          e.bins.push(bf);
        }
      }
      found.set(pkg, e);
    }
  }
  return [...found.values()];
}

/** Remove an npm copy (as `npm uninstall -g` does: its package folder and its commands). */
function removeNpmCopy(c, { inUse, selfVersion, olderOnly = false, confirm = () => true }) {
  const what = `the earlier CrowdCode™${c.version ? ` ${c.version}` : ""} from npm install -g`;
  if (olderOnly && c.version && selfVersion && compareVersions(c.version, selfVersion) === 0) {
    return null;
  }
  if (c.version && selfVersion && compareVersions(c.version, selfVersion) > 0) {
    return { level: "note", text: `a newer CrowdCode™ (${c.version}) from npm install -g is at ${c.pkg}; it is kept`, fix: "the shell finds whichever ccode comes first on PATH" };
  }
  const prefix = c.prefix ?? path.resolve(c.pkg, "..", "..", "..");
  const by = `npm uninstall -g --prefix ${prefix} enclawed-crowdcode`;
  if (inUse(c.pkg) || c.bins.some((b) => inUse(b))) {
    return { level: "note", text: `${what} is still running (${c.pkg}); it stays`, fix: `close its sessions, then remove it with: ${by}` };
  }
  if (!writable(path.dirname(c.pkg)) || c.bins.some((b) => !writable(path.dirname(b)))) {
    return { level: "note", text: `${what} is at ${c.pkg}, a folder only an administrator can change; it is kept`, fix: `remove it, as an administrator: ${by}` };
  }
  if (!confirm(`Remove ${what}, at ${c.pkg}? [Y/n] `)) {
    return { level: "note", text: `${what} is kept, at ${c.pkg}`, fix: `the shell may find its ccode first; remove it with: ${by}` };
  }
  try {
    for (const b of c.bins) {
      fs.rmSync(b, { force: true });
    }
    fs.rmSync(c.pkg, { recursive: true, force: true });
    return { level: "ok", text: `removed ${what}, so the shell finds this one; your settings and history are kept` };
  } catch (err) {
    return { level: "note", text: `could not remove ${what} at ${c.pkg}: ${String(err?.message ?? err).split("\n")[0]}`, fix: "remove it with: npm uninstall -g enclawed-crowdcode" };
  }
}

/** The installers' own earlier versions (<prefix>/versions/<v>), other than this one and those running. */
export function pruneOwnVersions({ root = ROOT, inUse = folderInUse } = {}) {
  const versionDir = path.resolve(root, "..", "..");
  const versionsDir = path.dirname(versionDir);
  const keep = path.basename(versionDir);
  // install.sh's commands start sessions through <prefix>/current: which version such a
  // session runs cannot be told, so while one runs, every earlier version stays.
  const viaCurrent = inUse(path.join(path.dirname(versionsDir), "current"));
  const removed = [];
  const running = [];
  let entries = [];
  try {
    entries = fs.readdirSync(versionsDir);
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e === keep || e.endsWith(".partial")) {
      continue;
    }
    const d = path.join(versionsDir, e);
    if (viaCurrent || inUse(d)) {
      running.push(e);
      continue;
    }
    try {
      fs.rmSync(d, { recursive: true, force: true });
      removed.push(e);
    } catch {
      running.push(e);
    }
  }
  if (!removed.length && !running.length) {
    return null;
  }
  return running.length
    ? { level: "note", text: `${removed.length ? `removed the earlier version${removed.length > 1 ? "s" : ""} ${removed.join(", ")}; ` : ""}${running.join(", ")} stay${running.length > 1 ? "" : "s"} while a session started from it is running`, fix: "it is removed the next time CrowdCode™ is installed" }
    : { level: "ok", text: `removed the earlier version${removed.length > 1 ? "s" : ""} ${removed.join(", ")}` };
}

/**
 * Every installer leaves one CrowdCode™: after its checks pass, older copies that
 * another way of installing left go (settings and history are shared and stay).
 * npm install -g: the installer scripts' copy. install.sh / install.ps1: their own
 * earlier versions and npm's copy (unless newer). The desktop app: its own earlier
 * versions, and the scripts' and npm's copies when they are older (it has no ccode
 * command, so the same version stays for the terminal). The desktop app's own copy is
 * left to the app (it updates itself). A running copy stays until next time;
 * Nothing keeps an older copy: in a security product, an old copy is an unpatched one.
 * Returns check entries.
 */
export function retireOldCopies({ kind, env = process.env, platform = process.platform, home = os.homedir(), root = ROOT, inUse = folderInUse, confirm = () => true } = {}) {
  if (!kind) {
    return [];
  }
  const selfVersion = versionOf(root);
  const out = [];
  if (kind === "script" || kind === "app") {
    out.push(pruneOwnVersions({ root, inUse }));
  }
  if (kind === "npm" || kind === "app") {
    out.push(retireInstallerCopy({ env, platform, home, inUse, maxVersion: kind === "app" ? selfVersion : null, confirm }));
    // Before 1.0.20 install.ps1 used "Programs\CrowdCode™", whose .cmd files named it "CrowdCode?" and did not start: removed too.
    if (platform === "win32" && !env.CROWDCODE_PREFIX) {
      const old = path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "CrowdCode\u2122");
      out.push(retireInstallerCopy({ env: { ...env, CROWDCODE_PREFIX: old }, platform, home, inUse, maxVersion: null, confirm }));
    }
  }
  // Every other global npm copy: on PATH, and in the usual places (another prefix, another Node.js of nvm's).
  for (const c of globalNpmCopies({ env, platform, home, self: root })) {
    out.push(removeNpmCopy(c, { inUse, selfVersion, olderOnly: kind === "app", confirm }));
  }
  return out.filter(Boolean);
}

/**
 * Global npm copies of CrowdCode™ other than `self`: those whose ccode is on PATH
 * (npmCopies), and those in the usual global folders, found or not: npm's prefix,
 * ~/.npm-global, /usr/local, /usr, Homebrew's, every Node.js nvm installed, and
 * %APPDATA%\npm on Windows. { pkg, prefix, version, bins }.
 */
export function globalNpmCopies({ env = process.env, platform = process.platform, home = os.homedir(), self = ROOT } = {}) {
  const win = platform === "win32";
  const found = new Map();
  const add = (c) => {
    let key = c.pkg;
    try {
      key = fs.realpathSync(c.pkg);
    } catch {
      return;
    }
    let me = path.resolve(self);
    try {
      me = fs.realpathSync(self);
    } catch {
      // as given
    }
    if (key !== me && !found.has(key) && fs.existsSync(path.join(c.pkg, "package.json"))) {
      found.set(key, c);
    }
  };
  for (const c of npmCopies({ env, platform, self })) {
    add(c);
  }
  const prefixes = new Set();
  const push = (p) => p && prefixes.add(path.resolve(p));
  push(env.npm_config_prefix);
  if (win) {
    push(path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "npm"));
  } else {
    for (const p of [path.join(home, ".npm-global"), path.join(home, ".local"), "/usr/local", "/usr", "/opt/homebrew"]) {
      push(p);
    }
    const nvm = path.join(env.NVM_DIR || path.join(home, ".nvm"), "versions", "node");
    try {
      for (const v of fs.readdirSync(nvm)) {
        push(path.join(nvm, v));
      }
    } catch {
      // no nvm
    }
  }
  for (const prefix of prefixes) {
    const pkg = win ? path.join(prefix, "node_modules", "enclawed-crowdcode") : path.join(prefix, "lib", "node_modules", "enclawed-crowdcode");
    const binDir = win ? prefix : path.join(prefix, "bin");
    const bins = (win ? ["ccode", "ccode.cmd", "ccode.ps1", "crowdcode", "crowdcode.cmd", "crowdcode.ps1"] : ["ccode", "crowdcode"]).map((b) => path.join(binDir, b)).filter((b) => {
      try {
        return win ? /enclawed-crowdcode/.test(fs.readFileSync(b, "utf8")) || b.endsWith(".ps1") : /enclawed-crowdcode/.test(fs.readlinkSync(b));
      } catch {
        return false;
      }
    });
    add({ pkg, prefix, version: versionOf(pkg), bins });
  }
  return [...found.values()];
}

/** Whether this process can change `dir` (create and remove in it). */
function writable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The question before removing an earlier installation: asked in the terminal (/dev/tty,
 * the console on Windows), Enter is yes. Yes to everything with install.sh --yes,
 * install.ps1 -Yes, or CROWDCODE_YES=1 (never npm's --yes: see installConfirm). With no terminal and no --yes, nothing is removed: each
 * installation is listed with the command that removes it.
 */
// Asks one question on the terminal, in its own process, so that a question nobody
// answers cannot hold the install forever (npm waits for this script): argv = the
// terminal to read, the one to write, the question. Prints y or n; exit 3: no answer.
const ASK_ON_TERMINAL = `
const fs = require("node:fs");
const [inPath, outPath, question] = process.argv.slice(1);
const fdIn = fs.openSync(inPath, "r");
const fdOut = fs.openSync(outPath, "w");
// On a line of its own, first and last: npm's progress spinner redraws only the line
// the cursor is on, so a question left there would be wiped before anyone saw it.
fs.writeSync(fdOut, "\\n  " + question + "\\n  y + Enter (or just Enter): yes · n + Enter: no\\n");
const buf = Buffer.alloc(1);
for (let tries = 0; tries < 3; tries++) {
  let line = "";
  let ended = true;
  while (fs.readSync(fdIn, buf, 0, 1, null) === 1) {
    if (buf[0] === 10) { ended = false; break; }
    line += String.fromCharCode(buf[0]);
  }
  if (ended) process.exit(3);
  const a = line.replace(/\\r/g, "").trim().toLowerCase();
  if (a === "" || a === "y" || a === "yes") { process.stdout.write("y"); process.exit(0); }
  if (a === "n" || a === "no") { process.stdout.write("n"); process.exit(0); }
  // Anything else (such as lines pasted before the install got here): ask again.
  fs.writeSync(fdOut, "  please answer y or n, then Enter\\n");
}
process.exit(3);
`;

/**
 * How the installer asks the person before it removes an earlier install. Yes to
 * everything (quiet, batch installs): CROWDCODE_YES=1 or --yes. npm's own --yes
 * (npm_config_yes) is never one: \`npx -y\` passes it on to whatever npx runs, and it only
 * means "install without asking" to npm, never "remove the other copies". Otherwise each question goes to the terminal (npm 7+ hides install scripts'
 * output, so not to stdout), on a line of its own; Enter is yes. Lines that are not an
 * answer are asked again; no answer within `timeoutMs` (default 60 s), a closed
 * terminal, or none at all: no, so the earlier copy is kept and its removal command shown.
 */
export function installConfirm({ env = process.env, argv = process.argv, platform = process.platform, tty, timeoutMs = 60_000 } = {}) {
  if (env.CROWDCODE_YES === "1" || argv.includes("--yes")) {
    return () => true;
  }
  const inPath = tty?.in ?? (platform === "win32" ? "\\\\.\\CONIN$" : "/dev/tty");
  const outPath = tty?.out ?? (platform === "win32" ? "\\\\.\\CONOUT$" : "/dev/tty");
  try {
    fs.closeSync(fs.openSync(inPath, "r"));
  } catch {
    return () => false;
  }
  let timedOut = false;
  return (question) => {
    if (timedOut) {
      return false; // nobody is there: ask no more questions, keep the rest too
    }
    const r = spawnSync(process.execPath, ["-e", ASK_ON_TERMINAL, inPath, outPath, question.replace(/\s+$/, "")], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: timeoutMs,
      encoding: "utf8",
    });
    if (r.error || r.signal) {
      timedOut = true;
      try {
        fs.writeFileSync(outPath, `  no answer in ${Math.round(timeoutMs / 1000)} s: kept\n`);
      } catch {
        // no terminal to tell
      }
    }
    return r.status === 0 && r.stdout === "y";
  };
}

/**
 * Whether a running program was started from `dir`, a folder or a command (a link such
 * as <prefix>/current or npm's bin/ccode, as it appears in the program's command line).
 * Linux: /proc; macOS and others: ps; Windows: a folder whose files are open cannot be
 * renamed (a command there: unknown, so no). When it cannot tell, yes.
 */
function folderInUse(dir) {
  const at = path.resolve(dir);
  const uses = (arg) => arg === at || arg.startsWith(at + path.sep);
  if (process.platform === "linux") {
    try {
      for (const pid of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(pid) || Number(pid) === process.pid) {
          continue;
        }
        try {
          if (fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some(uses)) {
            return true;
          }
        } catch {
          // gone, or not ours to read
        }
      }
      return false;
    } catch {
      return true;
    }
  }
  if (process.platform === "win32") {
    let isDir = false;
    try {
      isDir = fs.lstatSync(dir).isDirectory();
    } catch {
      return false;
    }
    if (!isDir) {
      return false;
    }
    // A running node.exe holds its files open: renaming the folder fails while it runs.
    try {
      const probe = `${at}.crowdcode-probe`;
      fs.renameSync(dir, probe);
      fs.renameSync(probe, dir);
      return false;
    } catch {
      return true;
    }
  }
  try {
    const self = String(process.pid);
    return execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .some((line) => {
        const m = /^\s*(\d+)\s+(.*)$/.exec(line);
        return m && m[1] !== self && m[2].split(/\s+/).some(uses);
      });
  } catch {
    return true;
  }
}

/** The checks: [{ level: "ok"|"note"|"fail", text, fix? }]. */
export async function installChecks({ env = process.env, platform = process.platform, nodeVersion = process.versions.node, importEnclawed = () => import("./enclawed.mjs").then((m) => m.loadFramework()), which = whichOnPath } = {}) {
  const out = [];
  const major = Number(nodeVersion.split(".")[0]);
  out.push(major >= 22 ? { level: "ok", text: `Node.js ${nodeVersion}` } : { level: "fail", text: `Node.js ${nodeVersion} is too old: CrowdCode™ needs 22 or newer`, fix: "install Node.js 22 LTS or newer (https://nodejs.org), then install CrowdCode™ again" });
  let fw = null;
  try {
    fw = await importEnclawed();
    const v = (await import("./enclawed.mjs")).enclawedVersion();
    out.push({ level: "ok", text: `Enclawed engine${v ? ` ${v}` : ""} loads` });
  } catch (err) {
    out.push({ level: "fail", text: `the Enclawed engine does not load: ${String(err?.message ?? err).split("\n")[0]}`, fix: "install again (npm install -g enclawed-crowdcode); if it persists, run: npm cache verify, then install again, and send this message to support@enclawed.com" });
  }
  if (fw?.containment?.containmentSupport) {
    try {
      const s = fw.containment.containmentSupport();
      out.push(s.ok ? { level: "ok", text: "Enclawed can run commands contained on this system" } : { level: "note", text: `Enclawed cannot run commands contained here (${s.reason})`, fix: `CrowdCode™ works; what Enclawed would run contained, it asks you about or refuses (${process.platform === "linux" ? "contained runs need unprivileged user namespaces, which only an administrator of this computer can turn on" : "contained runs need Linux or WSL"})` });
    } catch {
      // the engine says nothing about it: nothing to report
    }
  }
  // Where npm put the `ccode` command, and whether the shell finds it there.
  const prefix = env.npm_config_prefix;
  if (env.npm_config_global === "true" && prefix) {
    const bin = platform === "win32" ? prefix : path.join(prefix, "bin");
    const dirs = String(env.PATH ?? "").split(path.delimiter).map((d) => path.resolve(d));
    if (!dirs.includes(path.resolve(bin))) {
      out.push({ level: "note", text: `npm's command folder ${bin} is not on your PATH, so the shell won't find ccode`, fix: platform === "win32" ? `add ${bin} to your Path (Settings › System › About › Advanced system settings › Environment Variables)` : `add it: echo 'export PATH="${bin}:$PATH"' >> ~/.bashrc  (or ~/.zshrc), then open a new terminal` });
    } else {
      const found = which("ccode", env);
      if (found && path.resolve(path.dirname(found)) !== path.resolve(bin)) {
        out.push({ level: "note", text: `another ccode comes first on your PATH: ${found}`, fix: `remove it, or run this one as ${path.join(bin, "ccode")}` });
      } else {
        out.push({ level: "ok", text: `the commands ccode and crowdcode are in ${bin}` });
      }
    }
  }
  return out;
}

function whichOnPath(name, env) {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    return execFileSync(cmd, [name], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}

/** The report, as text. */
export function installReport({ version, checks, color = false, columns = 80, logo }) {
  const c = (code, s) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const failed = checks.filter((x) => x.level === "fail");
  const mark = { ok: c("32", "✓"), note: c("33", "!"), fail: c("31", "✗") };
  const lines = [""];
  lines.push(logo({ version, color, columns }));
  lines.push("");
  lines.push(failed.length ? c("1;31", `  Enclawed CrowdCode™ ${version} was NOT installed: ${failed.length === 1 ? "a must-have is missing" : `${failed.length} must-haves are missing`}`) : c("1;32", `  Enclawed CrowdCode™ ${version} installed successfully`));
  lines.push("");
  for (const x of checks) {
    lines.push(`  ${mark[x.level]} ${x.text}`);
    if (x.fix) {
      lines.push(`      ${c("2", `→ ${x.fix}`)}`);
    }
  }
  if (!failed.length) {
    lines.push("");
    lines.push(`  ${c("1", "Next:")}`);
    lines.push(`    ccode setup     choose where your models run (this computer, another one, a server)`);
    lines.push(`    ccode           start coding in any project folder`);
    lines.push(`    ccode doctor    check everything, with what to do when something is missing`);
    lines.push(`    Guide: https://enclawed.com/crowdcode/guide/`);
  } else {
    lines.push("");
    lines.push(`  ${c("2", "Fix what is marked ✗ and install again. Questions: support@enclawed.com")}`);
  }
  lines.push("");
  return lines.join("\n");
}

async function run() {
  const env = process.env;
  // Quiet where nobody reads it: as a library inside another project, in CI, or when asked.
  const global = env.npm_config_global === "true" || process.argv.includes("--installer");
  const quiet = env.CROWDCODE_QUIET_INSTALL || (env.CI && !process.argv.includes("--installer"));
  let version = "?";
  try {
    version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  } catch {
    // shown as ?
  }
  const checks = await installChecks({ env });
  const failed = checks.some((x) => x.level === "fail");
  // One CrowdCode™ installed: older copies go once this one passed its checks.
  if (!failed) {
    checks.push(...retireOldCopies({ kind: installKind({ env }), env, confirm: installConfirm({ env }) }));
    const linked = installKind({ env }) === "npm" ? linkCommandsOnPath({ env }) : null;
    if (linked) {
      const i = checks.findIndex((x) => /is not on your PATH, so the shell won't find ccode/.test(x.text));
      checks.splice(i < 0 ? checks.length : i, i < 0 ? 0 : 1, linked);
    }
  }
  if ((!global || quiet) && !failed) {
    return 0;
  }
  const t = terminal();
  const color = t.isTTY && !env.NO_COLOR;
  let logo;
  try {
    const { header } = await import("./brand.mjs");
    logo = ({ version: v, color: col, columns }) => header({ version: v, detail: ["Your coding agent, on your own models.", "Secured by Enclawed™.", "We the People AI"], color: col, columns });
  } catch {
    logo = ({ version: v }) => `Enclawed CrowdCode™ ${v}`;
  }
  const text = installReport({ version, checks, color, columns: Number(env.COLUMNS) || 80, logo });
  try {
    t.write(text);
  } catch {
    process.stdout.write(text);
  }
  t.close();
  if (failed) {
    // npm prints a failed script's error output: the reason, also without a terminal.
    process.stderr.write(`${installReport({ version, checks, color: false, columns: 80, logo: ({ version: v }) => `Enclawed CrowdCode™ ${v}` })}\n`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().then(
    (code) => process.exit(code),
    (err) => {
      // A bug in this report never fails an install that is otherwise fine.
      process.stderr.write(`crowdcode: the install report failed (${err?.message ?? err}); CrowdCode™ is installed: run ccode doctor\n`);
      process.exit(0);
    },
  );
}
