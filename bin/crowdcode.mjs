#!/usr/bin/env node
// `npx enclawed-crowdcode` (no arguments) installs CrowdCode™ for this user and sets it up:
// npx runs this from npm's own cache, which needs no administrator rights, so it works right
// after installing Node.js and npm, also where `npm install -g` cannot write its global folder.
// It hands over to the installer in this package (scripts/install.sh, install.ps1 on Windows)
// for exactly this version: home-folder install, the ccode command on PATH, earlier copies
// removed, a private Node.js 22 when this one is older, then `ccode setup`. Anything else run
// through npx (npx enclawed-crowdcode doctor, ...) runs as usual.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fromNpx = /[\\/]_npx[\\/]/.test(root) && !process.env.CROWDCODE_NO_SELF_INSTALL;
const args = process.argv.slice(2);

function selfInstall() {
  let version;
  try {
    version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  } catch {
    version = null;
  }
  const win = process.platform === "win32";
  const script = path.join(root, "scripts", win ? "install.ps1" : "install.sh");
  process.stdout.write(`Installing Enclawed CrowdCode™ ${version ?? ""} for this user (no administrator rights needed) ...\n`);
  const r = win
    ? spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Yes", ...(version ? ["-Version", version] : [])], { stdio: "inherit" })
    : spawnSync("bash", [script, "--yes", ...(version ? ["--version", version] : [])], { stdio: "inherit" });
  if (r.error) {
    process.stderr.write(`crowdcode: could not run the installer (${r.error.message}); install with: curl -fsSL https://raw.githubusercontent.com/enclawed/crowdcode/main/scripts/install.sh | bash\n`);
    process.exit(1);
  }
  process.exit(r.status ?? 1);
}

if (fromNpx && args.length === 0) {
  selfInstall();
}

// Too old a Node.js fails with a stack trace from deep inside (Array.prototype.toSorted and
// friends): refuse it here first, with what to do. The import below is dynamic so this runs.
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  process.stderr.write(`crowdcode: Node.js ${process.versions.node} is too old: CrowdCode™ needs Node.js 22 or newer (${process.execPath}).\nInstall everything without administrator rights (CrowdCode™ brings its own Node.js 22): npx enclawed-crowdcode\n`);
  process.exit(1);
}
const { main } = await import("../src/cli.mjs");

// Exit only once what was written has reached the terminal or pipe (asynchronous
// on some platforms, e.g. a Windows console): a clean close loses no output.
function finish(code) {
  process.exitCode = code;
  let pending = 2;
  const done = () => {
    if (--pending === 0) {
      process.exit(code);
    }
  };
  process.stdout.write("", done);
  process.stderr.write("", done);
  setTimeout(() => process.exit(code), 2000).unref();
}

main(args).then(finish, (err) => {
  try {
    process.stderr.write(`crowdcode: ${err?.message ?? err}\n`);
  } finally {
    finish(1);
  }
});
