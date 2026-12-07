// The install report: the logo and version, the checks, and a failed install with the reason.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { compareVersions, installChecks, installKind, installReport, npmCopies, retireInstallerCopy, retireOldCopies } from "../src/postinstall.mjs";
import { tmpRoot } from "./helpers.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const logo = ({ version }) => `LOGO ${version}`;
const fw = async () => ({ containment: { containmentSupport: () => ({ ok: true }) } });

test("install report: version, success, checks and what to do next", async () => {
  const checks = await installChecks({ env: {}, nodeVersion: "22.4.0", importEnclawed: fw });
  const text = installReport({ version: "9.9.9", checks, logo });
  assert.match(text, /LOGO 9\.9\.9/);
  assert.match(text, /Enclawed CrowdCode™ 9\.9\.9 installed successfully/);
  assert.match(text, /✓ Node\.js 22\.4\.0/);
  assert.match(text, /✓ Enclawed engine/);
  assert.match(text, /ccode setup/);
});

test("install report: a must-have missing fails the install with the reason and the fix", async () => {
  const checks = await installChecks({ env: {}, nodeVersion: "20.11.0", importEnclawed: async () => { throw new Error("Cannot find module 'enclawed'"); } });
  const text = installReport({ version: "9.9.9", checks, logo });
  assert.match(text, /9\.9\.9 was NOT installed: 2 must-haves are missing/);
  assert.match(text, /✗ Node\.js 20\.11\.0 is too old/);
  assert.match(text, /→ install Node\.js 22/);
  assert.match(text, /✗ the Enclawed engine does not load: Cannot find module 'enclawed'/);
  assert.ok(!/installed successfully/.test(text));
});

test("install report: notes for no containment, npm's folder not on PATH, another ccode first", async () => {
  const noCont = async () => ({ containment: { containmentSupport: () => ({ ok: false, reason: "macOS" }) } });
  const off = await installChecks({ env: { npm_config_global: "true", npm_config_prefix: "/opt/npm", PATH: "/usr/bin" }, platform: "linux", nodeVersion: "22.0.0", importEnclawed: noCont });
  assert.ok(off.some((c) => c.level === "note" && /contained here \(macOS\)/.test(c.text)));
  assert.ok(off.some((c) => c.level === "note" && /\/opt\/npm\/bin is not on your PATH/.test(c.text) && /export PATH/.test(c.fix)));
  const shadow = await installChecks({ env: { npm_config_global: "true", npm_config_prefix: "/opt/npm", PATH: "/srv/x/.local/bin:/opt/npm/bin" }, platform: "linux", nodeVersion: "22.0.0", importEnclawed: fw, which: () => "/srv/x/.local/bin/ccode" });
  assert.ok(shadow.some((c) => c.level === "note" && /another ccode comes first on your PATH: \/srv\/x\/\.local\/bin\/ccode/.test(c.text)));
  assert.ok(shadow.every((c) => c.level !== "fail"), "notes never fail the install");
});

test("install report: quiet when installed as a library; exits 0", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "src/postinstall.mjs")], { env: { ...process.env, npm_config_global: "" }, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  // As the installer runs it: the report.
  const out = execFileSync(process.execPath, [path.join(ROOT, "src/postinstall.mjs"), "--installer"], { env: { ...process.env, NO_COLOR: "1" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.ok(typeof out === "string");
});

test("install: npm's install removes the earlier copy of the installer scripts, only what is theirs, never while it runs", () => {
  const home = tmpRoot();
  const prefix = path.join(home, ".local", "share", "crowdcode");
  const bin = path.join(home, ".local", "bin");
  const make = () => {
    const pkg = path.join(prefix, "versions", "1.0.1", "node_modules", "enclawed-crowdcode");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "1.0.1" }));
    fs.rmSync(path.join(prefix, "current"), { force: true });
    fs.symlinkSync(path.join(prefix, "versions", "1.0.1"), path.join(prefix, "current"));
    fs.mkdirSync(bin, { recursive: true });
    for (const c of ["ccode", "crowdcode"]) {
      fs.writeFileSync(path.join(bin, c), "#!/bin/sh\n# enclawed-crowdcode shim (remove with: bash install.sh uninstall)\nexec node x \"$@\"\n");
    }
  };
  const env = { npm_config_global: "true", npm_config_prefix: path.join(home, ".npm-global") };
  make();
  fs.writeFileSync(path.join(bin, "other-tool"), "#!/bin/sh\n");
  const done = retireInstallerCopy({ env, platform: "linux", home, inUse: () => false });
  assert.equal(done.level, "ok");
  assert.match(done.text, /removed the earlier install \(1\.0\.1\)/);
  assert.ok(!fs.existsSync(prefix) && !fs.existsSync(path.join(bin, "ccode")) && !fs.existsSync(path.join(bin, "crowdcode")));
  assert.ok(fs.existsSync(path.join(bin, "other-tool")), "nothing else in ~/.local/bin is touched");
  assert.equal(retireInstallerCopy({ env, platform: "linux", home, inUse: () => false }), null, "nothing left: nothing to say");

  // A session started from it is running: its commands go, its folder stays.
  make();
  const busy = retireInstallerCopy({ env, platform: "linux", home, inUse: () => true });
  assert.equal(busy.level, "note");
  assert.ok(fs.existsSync(prefix) && !fs.existsSync(path.join(bin, "ccode")));

  // A ccode that isn't the installer's, and a folder holding anything else, stay.
  fs.rmSync(prefix, { recursive: true });
  make();
  fs.writeFileSync(path.join(bin, "ccode"), "#!/bin/sh\necho someone else's\n");
  fs.writeFileSync(path.join(prefix, "my-notes.txt"), "mine");
  retireInstallerCopy({ env, platform: "linux", home, inUse: () => false });
  assert.match(fs.readFileSync(path.join(bin, "ccode"), "utf8"), /someone else's/);
  assert.ok(fs.existsSync(path.join(prefix, "my-notes.txt")));
  assert.ok(!fs.existsSync(path.join(bin, "crowdcode")), "the installer's own command still goes");

  // npm installing into the installer's own folder: nothing earlier to remove.
  make();
  fs.rmSync(path.join(prefix, "my-notes.txt"));
  assert.equal(retireInstallerCopy({ env: { ...env, npm_config_prefix: path.join(prefix, "current") }, platform: "linux", home, inUse: () => false }), null);
  assert.ok(fs.existsSync(path.join(bin, "crowdcode")));
});

test("every installer leaves one CrowdCode™: older copies from the other ways of installing go", () => {
  const home = tmpRoot();
  const pkgJson = (dir, version) => {
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "enclawed-crowdcode", version }));
    fs.writeFileSync(path.join(dir, "bin", "crowdcode.mjs"), "");
  };
  // npm install -g's copy: <prefix>/lib/node_modules/enclawed-crowdcode, with ccode and crowdcode links in <prefix>/bin.
  const npmPrefix = path.join(home, ".npm-global");
  const npmPkg = path.join(npmPrefix, "lib", "node_modules", "enclawed-crowdcode");
  const npmBin = path.join(npmPrefix, "bin");
  const makeNpm = (version) => {
    pkgJson(npmPkg, version);
    fs.mkdirSync(npmBin, { recursive: true });
    for (const c of ["ccode", "crowdcode"]) {
      fs.rmSync(path.join(npmBin, c), { force: true });
      fs.symlinkSync(path.join("..", "lib", "node_modules", "enclawed-crowdcode", "bin", "crowdcode.mjs"), path.join(npmBin, c));
    }
  };
  // The installer script's copy, at 1.0.5 now, with 1.0.3 and 1.0.4 left from before.
  const prefix = path.join(home, ".local", "share", "crowdcode");
  const self = path.join(prefix, "versions", "1.0.5", "node_modules", "enclawed-crowdcode");
  for (const v of ["1.0.3", "1.0.4", "1.0.5"]) {
    pkgJson(path.join(prefix, "versions", v, "node_modules", "enclawed-crowdcode"), v);
  }
  const env = { PATH: `${npmBin}:/usr/bin` };
  assert.equal(installKind({ root: self, env, platform: "linux", home, argv: ["node", "postinstall.mjs", "--installer"] }), "script");
  assert.equal(installKind({ root: self, env: { npm_config_global: "true" }, platform: "linux", home, argv: ["node", "postinstall.mjs"] }), "npm");
  assert.equal(installKind({ root: path.join(home, "Library", "Application Support", "CrowdCode", "versions", "1.0.5", "node_modules", "enclawed-crowdcode"), env, platform: "darwin", home, argv: ["--installer"] }), "app");
  assert.equal(installKind({ root: "/srv/x/project/node_modules/enclawed-crowdcode", env: {}, platform: "linux", home, argv: [] }), null, "a project's dependency removes nothing");

  // install.sh: its own earlier versions and npm's older copy go.
  makeNpm("1.0.4");
  assert.deepEqual(npmCopies({ env, platform: "linux", self }).map((c) => c.version), ["1.0.4"]);
  const r = retireOldCopies({ kind: "script", env, platform: "linux", home, root: self, inUse: () => false });
  assert.ok(r.some((c) => c.level === "ok" && /removed the earlier versions 1\.0\.3, 1\.0\.4/.test(c.text)), JSON.stringify(r));
  assert.ok(r.some((c) => c.level === "ok" && /removed the earlier CrowdCode™ 1\.0\.4 from npm install -g/.test(c.text)));
  assert.deepEqual(fs.readdirSync(path.join(prefix, "versions")), ["1.0.5"]);
  assert.ok(!fs.existsSync(npmPkg) && !fs.existsSync(path.join(npmBin, "ccode")) && !fs.existsSync(path.join(npmBin, "crowdcode")));

  // A newer npm copy is kept; a running one stays until next time; nothing else keeps an old copy.
  makeNpm("2.0.0");
  assert.match(retireOldCopies({ kind: "script", env, platform: "linux", home, root: self, inUse: () => false }).find((c) => /npm/.test(c.text)).text, /newer CrowdCode™ \(2\.0\.0\).*kept/);
  makeNpm("1.0.1");
  const busy = retireOldCopies({ kind: "script", env, platform: "linux", home, root: self, inUse: (d) => d === path.join(npmBin, "ccode") });
  assert.ok(busy.some((c) => c.level === "note" && /still running/.test(c.text)));
  assert.ok(fs.existsSync(npmPkg));
  assert.ok(retireOldCopies({ kind: "script", env: { ...env, CROWDCODE_KEEP_OLD: "1" }, platform: "linux", home, root: self, inUse: () => false }).some((c) => c.level === "ok" && /1\.0\.1 from npm/.test(c.text)), "no setting keeps an old copy");
  makeNpm("1.0.1");
  // A session started through <prefix>/current: every earlier version stays.
  pkgJson(path.join(prefix, "versions", "1.0.4", "node_modules", "enclawed-crowdcode"), "1.0.4");
  retireOldCopies({ kind: "script", env: {}, platform: "linux", home, root: self, inUse: (d) => d === path.join(prefix, "current") });
  assert.ok(fs.existsSync(path.join(prefix, "versions", "1.0.4")));

  // The desktop app: the script's copy goes when it is not newer, and npm's.
  const app = path.join(home, ".local", "share", "crowdcode-app");
  const appSelf = path.join(app, "versions", "1.0.6", "node_modules", "enclawed-crowdcode");
  pkgJson(appSelf, "1.0.6");
  pkgJson(path.join(app, "versions", "1.0.5", "node_modules", "enclawed-crowdcode"), "1.0.5");
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.symlinkSync(path.join(prefix, "versions", "1.0.5"), path.join(prefix, "current"));
  const appR = retireOldCopies({ kind: "app", env, platform: "linux", home, root: appSelf, inUse: () => false });
  assert.ok(appR.some((c) => /removed the earlier version 1\.0\.5$/.test(c.text)), JSON.stringify(appR));
  assert.ok(appR.some((c) => /removed the earlier install \(1\.0\.5\) by CrowdCode™'s installer/.test(c.text)), JSON.stringify(appR));
  assert.ok(!fs.existsSync(prefix) && !fs.existsSync(npmPkg));
  assert.deepEqual(fs.readdirSync(path.join(app, "versions")), ["1.0.6"]);
  // The same version from npm stays for the terminal (the app has no ccode command).
  makeNpm("1.0.6");
  assert.deepEqual(retireOldCopies({ kind: "app", env, platform: "linux", home, root: appSelf, inUse: () => false }), []);
  assert.ok(fs.existsSync(npmPkg));

  assert.equal(compareVersions("1.0.10", "1.0.9"), 1);
  assert.equal(compareVersions("1.0.4", "1.0.4"), 0);
});
