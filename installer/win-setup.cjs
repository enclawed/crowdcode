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
// No ™ in file or folder names (it breaks in ASCII scripts and code pages); the shortcut still shows "CrowdCode".
const SHORTCUT_NAME = "CrowdCode.lnk";
// The Start menu shortcut's name before 1.0.20: removed when installing and uninstalling.
const OLD_SHORTCUT_NAME = "CrowdCode\u2122.lnk";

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
  fs.rmSync(path.join(startMenuDir(env), OLD_SHORTCUT_NAME), { force: true });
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
async function ensureNode(dir, cfg, log, { extract = extractZip, fetchFile = download } = {}) {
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
  const partial = path.join(dir, "node.partial");
  // An antivirus (Norton, for one) may delete or hold a new program's files while it checks the
  // program that made them: node.exe (signed by the OpenJS Foundation) vanishes right after it is
  // unpacked. The check takes a minute or two; wait for it and unpack again, a few times, from a
  // download checked against its SHA-256 each time (the antivirus may have taken the zip too).
  const waits = cfg.antivirusWaits ?? [0, 20_000, 30_000, 45_000, 60_000];
  for (let attempt = 0; ; attempt++) {
    if (waits[attempt]) {
      log(`setup: node.exe was removed right after unpacking (an antivirus checking CrowdCode™?); unpacking again in ${waits[attempt] / 1000} s`);
      await new Promise((r) => setTimeout(r, waits[attempt]));
    }
    if (!fs.existsSync(zip)) {
      log(`setup: downloading ${cfg.mirror}/${cfg.nodeVersion}/${name}`);
      await fetchFile(`${cfg.mirror}/${cfg.nodeVersion}/${name}`, zip);
    }
    verifyFile(zip, cfg.sha256);
    fs.rmSync(partial, { recursive: true, force: true });
    extract(zip, partial);
    const files = fs.existsSync(partial) ? fs.readdirSync(partial) : [];
    // A file the antivirus is still holding may appear a moment later.
    for (let i = 0; i < 10 && !fs.existsSync(path.join(partial, "node.exe")); i++) {
      await new Promise((r) => setTimeout(r, cfg.antivirusPollMs ?? 500));
    }
    if (fs.existsSync(path.join(partial, "node.exe"))) {
      break;
    }
    log(`setup: unpacked ${files.length} entries without node.exe (attempt ${attempt + 1} of ${waits.length})`);
    if (attempt + 1 >= waits.length) {
      const err = new Error(
        "Node.js (node.exe, signed by the OpenJS Foundation) was removed right after it was unpacked, again and again. " +
          "This is what an antivirus such as Norton does while it checks a new program. " +
          "Let its check of CrowdCode™ finish; if it asks, mark CrowdCode™ as trusted (or restore it from its quarantine), then open CrowdCode™ again.",
      );
      err.antivirus = true;
      throw err;
    }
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

/**
 * Everything CrowdCode™ put on this computer, for the uninstaller: { program: [folders], data:
 * [folders], pathDirs: [PATH entries] }. program: the app's folder, the install.ps1 copies (now
 * and before 1.0.20), the runtimes (llama.cpp, Python, the training environment, AirLLM) and
 * the vLLM environment. data (removed only when the person says so): settings, history,
 * sessions and logs, and the model folders CrowdCode™ downloaded into its models folder (read
 * from its settings; a models folder left empty goes too). Never a project, and never a shared
 * program's data (Ollama's models, Hugging Face's cache).
 */
function leftovers(dir, env = process.env, home = os.homedir()) {
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
  const scriptCopies = [path.join(local, "Programs", "CrowdCode"), path.join(local, "Programs", "CrowdCode\u2122")];
  const program = [dir, ...scriptCopies, path.join(home, ".local", "share", "crowdcode"), path.join(home, "crowdcode-vllm")];
  const configDir = path.join(roaming, "crowdcode");
  const data = [configDir, path.join(home, ".local", "state", "crowdcode")];
  let modelsDir = path.join(home, "models");
  try {
    const c = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
    if (typeof c.modelsDir === "string") {
      modelsDir = path.resolve(c.modelsDir.replace(/^~(?=$|[\\/])/, home));
    }
    for (const s of [...(c.servers ?? []), ...(c.models ?? [])]) {
      const m = typeof s?.model === "string" ? path.resolve(s.model) : null;
      // Only folders inside the models folder: a model the person keeps elsewhere is theirs.
      if (m && m.startsWith(modelsDir + path.sep) && !data.includes(m)) {
        data.push(path.dirname(m) === modelsDir ? m : path.join(modelsDir, path.relative(modelsDir, m).split(path.sep)[0]));
      }
    }
  } catch {
    // no settings
  }
  return { program, data, modelsDir, pathDirs: scriptCopies.map((p) => path.join(p, "bin")) };
}

/** Stop every program running from one of these folders (model servers, sessions), so nothing is locked. */
function stopProgramsIn(folders) {
  const list = folders.map((f) => psText(f.endsWith("\\") ? f : `${f}\\`)).join(", ");
  powershell(`$roots = @(${list})\nGet-Process | Where-Object { $p = $_.Path; $p -and ($roots | Where-Object { $p.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }) -and $_.Id -ne ${process.pid} } | Stop-Process -Force -ErrorAction SilentlyContinue`);
}

/** Remove a folder, retrying while Windows still holds a file in it; true when it is gone. */
async function removeFolder(f) {
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(f, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      // still locked: try again
    }
    if (!fs.existsSync(f)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return !fs.existsSync(f);
}

async function uninstall(dir, { yes, fromApp, noShortcut, removeData, env, log }) {
  if (!yes && !messageBox(`Remove CrowdCode™ from this computer?\n\nThis closes CrowdCode™ and removes everything it installed: the app, the ccode command, the model runtimes, its Start menu and Apps entries.\n\nYour projects are never touched.`, { yesNo: true })) {
    return 0;
  }
  const plan = leftovers(dir, env);
  if (!yes) {
    removeData = messageBox(`Also remove your CrowdCode™ settings, history and the models it downloaded?\n\nYes: nothing of CrowdCode™ stays on this computer.\nNo: they stay, for a later CrowdCode™ to use.`, { yesNo: true });
  }
  log(`uninstall${removeData ? " (with settings, history and models)" : ""}`);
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
    fs.rmSync(path.join(startMenuDir(env), OLD_SHORTCUT_NAME), { force: true });
    reg(["delete", UNINSTALL_KEY, "/f"]);
  }
  // Model servers and sessions running from CrowdCode™'s folders hold files open: stopped first.
  const folders = [...plan.program, ...(removeData ? plan.data : [])].filter((f) => fs.existsSync(f));
  if (folders.length) {
    stopProgramsIn(folders);
  }
  // The ccode command's folders come off the PATH.
  const drop = plan.pathDirs.map((d) => psText(d)).join(", ");
  powershell(`$drop = @(${drop})\n$p = [Environment]::GetEnvironmentVariable("Path", "User")\nif ($p) { $kept = ($p -split ";") | Where-Object { $e = $_; $_ -and -not ($drop | Where-Object { $_ -ieq $e }) }\n  if (($kept -join ";") -ne $p) { [Environment]::SetEnvironmentVariable("Path", ($kept -join ";"), "User") } }`);
  // Everything else now; this program's own folder once it has exited (below).
  const left = [];
  for (const f of folders.filter((f) => f !== dir)) {
    if (!(await removeFolder(f))) {
      left.push(f);
    }
  }
  if (removeData) {
    try {
      if (fs.existsSync(plan.modelsDir) && fs.readdirSync(plan.modelsDir).length === 0) {
        fs.rmdirSync(plan.modelsDir);
      }
    } catch {
      // not empty, or not ours
    }
  }
  log(left.length ? `uninstall: could not remove ${left.join(", ")}` : "uninstall: everything removed");
  if (!yes) {
    messageBox(
      left.length
        ? `CrowdCode™ was removed, except these folders, which Windows still holds open; they are removed when you uninstall again after a restart:\n${left.join("\n")}`
        : `CrowdCode™ was removed${removeData ? ", with its settings, history and models" : ". Your settings, history and models stay"}. Your projects are untouched.`,
    );
  }
  // This program runs from the folder: a hidden cmd.exe removes it once this has exited, trying for up to a minute.
  const cmd = path.join(env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  const loop = `for /l %i in (1,1,30) do (if exist "${dir}" (ping -n 3 127.0.0.1 >nul & rmdir /s /q "${dir}"))`;
  const child = spawn(cmd, ["/d", "/s", "/c", `"${loop}"`], { cwd: os.tmpdir(), detached: true, windowsHide: true, windowsVerbatimArguments: true, stdio: "ignore" });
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
      return await uninstall(dir, { yes: argv.includes("--yes"), fromApp: argv.includes("--from-app"), noShortcut: argv.includes("--no-shortcut") || Boolean(env.CROWDCODE_NO_SHORTCUT), removeData: argv.includes("--remove-data"), env, log });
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
      const hint = err?.antivirus ? "" : "\n\nCheck this computer's internet connection and try again.";
      messageBox(`CrowdCode™ could not start:\n\n${err?.message ?? err}${hint} Details are in ${logFile}`, { error: true });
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
  module.exports = { sha256File, verifyFile, appDirOf, ensureNode, leftovers, UNINSTALL_KEY, SHORTCUT_NAME };
}
