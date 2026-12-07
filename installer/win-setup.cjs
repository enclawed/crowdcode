// CrowdCode™ for Windows: the main script of CrowdCode-Setup-<v>-windows-<arch>.exe
// (a Node.js single executable application, built by installer/build.mjs, with no
// console window). Double-clicked, it:
//   1. copies itself to %LOCALAPPDATA%\CrowdCode\CrowdCode.exe, with a Start menu
//      entry and an entry in Settings > Apps (for this person only, no administrator);
//   2. gets the official Node.js it was built with from nodejs.org, and uses it only
//      when its SHA-256 is the one written into this program at build time;
//   3. writes the app (launcher.mjs) next to it and starts it, hidden: the app opens
//      the browser, where everything else happens. Then this program exits.
// `CrowdCode.exe --uninstall` removes the Start menu entry, the Apps entry and the
// folder (after asking); settings and history in the home folder stay.
//
// Options for testing: --app-dir DIR (or CROWDCODE_APP_DIR) and --no-shortcut (no
// Start menu or Apps entry); --yes answers the uninstall question (--from-app: the
// app asked, and is closing); --wait waits for
// the app instead of leaving it running (with --no-browser it prints the page address).
"use strict";

const { execFileSync, spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

const UNINSTALL_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CrowdCode";
const SHORTCUT_NAME = "CrowdCode™.lnk";

function seaApi() {
  try {
    const sea = require("node:sea");
    return sea.isSea() ? sea : null;
  } catch {
    return null;
  }
}

/** The SHA-256 of a file, as lowercase hex. */
function sha256File(file) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) {
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

/** Refuses (throws) a file whose SHA-256 is not the expected one, written in at build time. */
function verifyFile(file, expected) {
  if (!/^[0-9a-f]{64}$/.test(String(expected))) {
    throw new Error("no expected fingerprint for this download");
  }
  const actual = sha256File(file);
  if (actual !== expected) {
    throw Object.assign(new Error(`the download ${path.basename(file)} does not match its expected fingerprint (SHA-256 ${actual}, expected ${expected}), so it was not used`), { code: "EHASH" });
  }
  return true;
}

function appDirOf(argv, env) {
  const i = argv.indexOf("--app-dir");
  if (i >= 0 && argv[i + 1]) {
    return path.resolve(argv[i + 1]);
  }
  if (env.CROWDCODE_APP_DIR) {
    return path.resolve(env.CROWDCODE_APP_DIR);
  }
  return path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "CrowdCode");
}

function download(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    if (!url.startsWith("https://")) {
      reject(new Error(`refusing a download that is not HTTPS: ${url}`));
      return;
    }
    const req = https.get(url, { headers: { "User-Agent": "CrowdCode-setup" }, timeout: 60_000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).href, dest, redirects - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`${url} answered ${res.statusCode}`));
        return;
      }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on("finish", () => out.close(() => resolve(dest)));
      out.on("error", reject);
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`${url}: no answer`)));
    req.on("error", reject);
  });
}

function powershell(script, { capture = false } = {}) {
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  const r = spawnSync("powershell.exe", args, { windowsHide: true, encoding: "utf8" });
  if (capture) {
    return String(r.stdout ?? "").trim();
  }
  return r.status === 0;
}

/** A PowerShell string literal of any text (no quoting problems: it travels as base64). */
const psText = (s) => `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(String(s), "utf8").toString("base64")}')))`;

function messageBox(text, { yesNo = false, error = false } = {}) {
  const buttons = yesNo ? "YesNo" : "OK";
  const icon = error ? "Error" : yesNo ? "Question" : "Information";
  const out = powershell(`Add-Type -AssemblyName System.Windows.Forms\n[Console]::Out.Write([System.Windows.Forms.MessageBox]::Show(${psText(text)}, ${psText("CrowdCode™")}, '${buttons}', '${icon}'))`, { capture: true });
  return out === "Yes" || out === "OK";
}

function startMenuDir(env) {
  return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs");
}

function createShortcut(exe, dir, env) {
  const lnk = path.join(startMenuDir(env), SHORTCUT_NAME);
  return powershell(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psText(lnk)})\n$s.TargetPath = ${psText(exe)}\n$s.WorkingDirectory = ${psText(dir)}\n$s.IconLocation = ${psText(`${exe},0`)}\n$s.Description = ${psText("Enclawed CrowdCode™: a coding agent on your own models")}\n$s.Save()`);
}

function reg(args) {
  try {
    execFileSync("reg.exe", args, { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function registerApp(exe, dir, version) {
  const add = (name, type, data) => reg(["add", UNINSTALL_KEY, "/v", name, "/t", type, "/d", String(data), "/f"]);
  add("DisplayName", "REG_SZ", "CrowdCode™");
  add("Publisher", "REG_SZ", "Enclawed, Inc.");
  add("DisplayVersion", "REG_SZ", version);
  add("DisplayIcon", "REG_SZ", `${exe},0`);
  add("UninstallString", "REG_SZ", `"${exe}" --uninstall`);
  add("QuietUninstallString", "REG_SZ", `"${exe}" --uninstall --yes`);
  add("InstallLocation", "REG_SZ", dir);
  add("URLInfoAbout", "REG_SZ", "https://enclawed.com/crowdcode/");
  add("NoModify", "REG_DWORD", 1);
  add("NoRepair", "REG_DWORD", 1);
  add("EstimatedSize", "REG_DWORD", 1_500_000);
}

/** Extract Node.js's zip into dest (its top folder left out): Windows' own tar.exe, else PowerShell. */
function extractZip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  if (fs.existsSync(tar)) {
    const r = spawnSync(tar, ["-xf", zip, "--strip-components=1", "-C", dest], { windowsHide: true, stdio: "ignore" });
    if (r.status === 0) {
      return;
    }
  }
  const tmp = `${dest}.x`;
  fs.rmSync(tmp, { recursive: true, force: true });
  if (!powershell(`Expand-Archive -LiteralPath ${psText(zip)} -DestinationPath ${psText(tmp)} -Force`)) {
    throw new Error("could not extract Node.js");
  }
  const [top] = fs.readdirSync(tmp);
  for (const e of fs.readdirSync(path.join(tmp, top))) {
    fs.renameSync(path.join(tmp, top, e), path.join(dest, e));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

/** node.exe of the pinned version in dir\node, downloaded and checked when it isn't there yet. */
async function ensureNode(dir, cfg, log) {
  const nodeDir = path.join(dir, "node");
  const exe = path.join(nodeDir, "node.exe");
  const marker = path.join(nodeDir, "crowdcode-node.txt");
  const want = `${cfg.nodeVersion} ${cfg.arch} ${cfg.sha256}`;
  let have = "";
  try {
    have = fs.readFileSync(marker, "utf8").trim();
  } catch {
    have = "";
  }
  if (have === want && fs.existsSync(exe)) {
    return exe;
  }
  const name = `node-${cfg.nodeVersion}-win-${cfg.arch}.zip`;
  const dl = path.join(dir, "download");
  fs.rmSync(dl, { recursive: true, force: true });
  fs.mkdirSync(dl, { recursive: true });
  const zip = path.join(dl, name);
  log(`setup: downloading ${cfg.mirror}/${cfg.nodeVersion}/${name}`);
  await download(`${cfg.mirror}/${cfg.nodeVersion}/${name}`, zip);
  verifyFile(zip, cfg.sha256);
  const partial = path.join(dir, "node.partial");
  fs.rmSync(partial, { recursive: true, force: true });
  extractZip(zip, partial);
  if (!fs.existsSync(path.join(partial, "node.exe"))) {
    throw new Error("the Node.js download has no node.exe");
  }
  fs.writeFileSync(path.join(partial, "crowdcode-node.txt"), `${want}\n`);
  if (fs.existsSync(nodeDir)) {
    const old = path.join(dir, `node.old-${Date.now()}`);
    try {
      fs.renameSync(nodeDir, old);
    } catch {
      // The running app uses it: keep it this time, the new one comes next start.
      log("setup: Node.js is in use; it is replaced the next time CrowdCode™ starts");
      fs.rmSync(partial, { recursive: true, force: true });
      fs.rmSync(dl, { recursive: true, force: true });
      return exe;
    }
    fs.rmSync(old, { recursive: true, force: true });
  }
  fs.renameSync(partial, nodeDir);
  fs.rmSync(dl, { recursive: true, force: true });
  return exe;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function readLock(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "launcher.lock"), "utf8"));
  } catch {
    return null;
  }
}

async function uninstall(dir, { yes, fromApp, noShortcut, env, log }) {
  if (!yes && !messageBox(`Remove CrowdCode™ from this computer?\n\nThis closes CrowdCode™ and removes it and its folder:\n${dir}\n\nYour projects, and your CrowdCode™ settings and history, stay.`, { yesNo: true })) {
    return 0;
  }
  log("uninstall");
  const lock = readLock(dir);
  if (lock?.pid && lock.pid !== process.pid) {
    if (fromApp) {
      // The app asked for this and is closing its projects: wait for it (up to 20 s).
      for (let i = 0; i < 40 && alive(lock.pid); i++) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (alive(lock.pid)) {
      spawnSync("taskkill.exe", ["/PID", String(lock.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    }
  }
  if (!noShortcut) {
    fs.rmSync(path.join(startMenuDir(env), SHORTCUT_NAME), { force: true });
    reg(["delete", UNINSTALL_KEY, "/f"]);
  }
  if (!yes) {
    messageBox("CrowdCode™ was removed. Your projects, settings and history stay.");
  }
  // This program runs from the folder: a hidden cmd.exe removes it once this has exited.
  const cmd = path.join(env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  const child = spawn(cmd, ["/d", "/s", "/c", `"ping -n 4 127.0.0.1 >nul & rmdir /s /q "${dir}""`], { cwd: os.tmpdir(), detached: true, windowsHide: true, windowsVerbatimArguments: true, stdio: "ignore" });
  child.unref();
  return 0;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const sea = seaApi();
  const cfg = JSON.parse(sea ? sea.getAsset("config.json", "utf8") : fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
  cfg.mirror = env.CROWDCODE_NODE_MIRROR || "https://nodejs.org/dist";
  const dir = appDirOf(argv, env);
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, "launcher.log");
  const log = (line) => {
    try {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // nowhere to log
    }
  };
  const quietErrors = Boolean(env.CROWDCODE_SETUP_QUIET);
  try {
    if (argv.includes("--uninstall")) {
      return await uninstall(dir, { yes: argv.includes("--yes"), fromApp: argv.includes("--from-app"), noShortcut: argv.includes("--no-shortcut") || Boolean(env.CROWDCODE_NO_SHORTCUT), env, log });
    }
    log(`setup ${cfg.version} (${cfg.arch}) from ${process.execPath}`);
    // Double-clicked twice while Node.js downloads: the second one leaves it to the first.
    const busy = path.join(dir, "setup.busy");
    try {
      const st = fs.statSync(busy);
      if (Date.now() - st.mtimeMs < 10 * 60_000) {
        log("setup: another setup is running");
        return 0;
      }
    } catch {
      // not busy
    }
    fs.writeFileSync(busy, String(process.pid));
    try {
      const exe = path.join(dir, "CrowdCode.exe");
      if (sea && path.resolve(process.execPath).toLowerCase() !== path.resolve(exe).toLowerCase()) {
        try {
          fs.copyFileSync(process.execPath, exe);
        } catch {
          // The installed copy is running: move it aside (Windows allows that), then copy.
          const aside = path.join(dir, `CrowdCode.old-${Date.now()}.exe`);
          fs.renameSync(exe, aside);
          fs.copyFileSync(process.execPath, exe);
        }
      }
      for (const e of fs.readdirSync(dir)) {
        if (/^CrowdCode\.old-\d+\.exe$/.test(e)) {
          fs.rmSync(path.join(dir, e), { force: true });
        }
      }
      if (!argv.includes("--no-shortcut")) {
        createShortcut(exe, dir, env);
        registerApp(exe, dir, cfg.version);
      }
      const node = await ensureNode(dir, cfg, log);
      const launcher = path.join(dir, "launcher.mjs");
      fs.writeFileSync(launcher, sea ? sea.getAsset("launcher.mjs", "utf8") : fs.readFileSync(path.join(__dirname, "launcher.mjs"), "utf8"));
      const childEnv = { ...env };
      if (argv.includes("--app-dir")) {
        childEnv.CROWDCODE_APP_DIR = dir;
      }
      if (argv.includes("--no-shortcut")) {
        childEnv.CROWDCODE_NO_SHORTCUT = "1";
      }
      if (argv.includes("--no-browser")) {
        childEnv.CROWDCODE_NO_BROWSER = "1";
      }
      const wait = argv.includes("--wait");
      log(`setup: starting ${node} ${launcher}`);
      const child = spawn(node, [launcher], { cwd: dir, env: childEnv, detached: !wait, windowsHide: true, stdio: wait ? "inherit" : "ignore" });
      if (wait) {
        return await new Promise((r) => child.on("close", (c) => r(c ?? 0)));
      }
      child.unref();
      return 0;
    } finally {
      fs.rmSync(busy, { force: true });
    }
  } catch (err) {
    log(`setup failed: ${err?.stack ?? err}`);
    if (!quietErrors) {
      messageBox(`CrowdCode™ could not start:\n\n${err?.message ?? err}\n\nCheck this computer's internet connection and try again. Details are in ${logFile}`, { error: true });
    }
    return 1;
  }
}

if (require.main === module || seaApi()) {
  main().then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
} else {
  module.exports = { sha256File, verifyFile, appDirOf, ensureNode, UNINSTALL_KEY, SHORTCUT_NAME };
}
