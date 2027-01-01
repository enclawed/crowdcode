import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { tmpRoot } from "./helpers.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The package as npx lays it out (…/_npx/<hash>/node_modules/enclawed-crowdcode), with a stand-in installer. */
function npxCopy(root, installer) {
  const pkg = path.join(root, "_npx", "abc123", "node_modules", "enclawed-crowdcode");
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "bin", "crowdcode.mjs"), path.join(pkg, "bin", "crowdcode.mjs"));
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "enclawed-crowdcode", version: "9.8.7", type: "module" }));
  fs.writeFileSync(path.join(pkg, "scripts", "install.sh"), installer);
  return pkg;
}

test("npx enclawed-crowdcode with no arguments hands over to the installer for exactly its own version, with --yes", { skip: process.platform === "win32" }, () => {
  const root = tmpRoot();
  const seen = path.join(root, "args");
  const pkg = npxCopy(root, `printf '%s\\n' "$@" > ${JSON.stringify(seen)}\nexit 7\n`);
  const r = spawnSync(process.execPath, [path.join(pkg, "bin", "crowdcode.mjs")], { encoding: "utf8", env: { ...process.env, CROWDCODE_NO_SELF_INSTALL: "" } });
  assert.equal(r.status, 7, "the installer's exit status is the command's");
  assert.match(r.stdout, /Installing Enclawed CrowdCode™ 9\.8\.7 for this user/);
  assert.deepEqual(fs.readFileSync(seen, "utf8").trim().split("\n"), ["--yes", "--version", "9.8.7"]);
});

test("npx with arguments, or a copy that is not in npx's cache, runs as usual (no installer)", { skip: process.platform === "win32" }, () => {
  const root = tmpRoot();
  const seen = path.join(root, "args");
  const pkg = npxCopy(root, `touch ${JSON.stringify(seen)}\n`);
  const r = spawnSync(process.execPath, [path.join(pkg, "bin", "crowdcode.mjs"), "--version"], { encoding: "utf8" });
  assert.ok(!fs.existsSync(seen), "an argument: no self-install");
  void r;
  const r2 = spawnSync(process.execPath, [path.join(ROOT, "bin", "crowdcode.mjs"), "--version"], { encoding: "utf8" });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(!fs.existsSync(seen));
});

test("npx running npm's global copy (even an older one: npm 9 prefers it over its cache) installs too; an installed copy never does", { skip: process.platform === "win32" }, () => {
  const root = tmpRoot();
  const layouts = {
    global: path.join(root, "prefix", "lib", "node_modules", "enclawed-crowdcode"),
    installed: path.join(root, "share", "crowdcode", "versions", "9.8.7", "node_modules", "enclawed-crowdcode"),
  };
  for (const [name, pkg] of Object.entries(layouts)) {
    const seen = path.join(root, `args-${name}`);
    fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "bin", "crowdcode.mjs"), path.join(pkg, "bin", "crowdcode.mjs"));
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "enclawed-crowdcode", version: "9.8.7", type: "module" }));
    fs.writeFileSync(path.join(pkg, "scripts", "install.sh"), `printf '%s\\n' "$@" > ${JSON.stringify(seen)}\nexit 7\n`);
    const env = { ...process.env, npm_command: "exec", CROWDCODE_NO_SELF_INSTALL: "", CROWDCODE_NO_FIRST_RUN: "1", CROWDCODE_STATE_DIR: path.join(root, "state") };
    if (name === "global") {
      const r = spawnSync(process.execPath, [path.join(pkg, "bin", "crowdcode.mjs")], { encoding: "utf8", env });
      assert.equal(r.status, 7, r.stderr);
      assert.deepEqual(fs.readFileSync(seen, "utf8").trim().split("\n"), ["--yes", "--version", "9.8.7"]);
    } else {
      // No arguments, as npx passes them; this copy has no src/, so past the self-install check it stops at the import.
      const r = spawnSync(process.execPath, [path.join(pkg, "bin", "crowdcode.mjs")], { encoding: "utf8", env, timeout: 30000 });
      assert.notEqual(r.status, 7, "the stand-in installer did not run");
      assert.doesNotMatch(r.stdout, /Installing Enclawed CrowdCode/);
      assert.ok(!fs.existsSync(seen), "an installed copy run through npm exec never reinstalls itself");
    }
  }
});

test("the installer takes --version and refuses one that is not a version", { skip: process.platform === "win32" }, () => {
  const r = spawnSync("bash", [path.join(ROOT, "scripts", "install.sh"), "--check", "--yes", "--version", "1.0;rm -rf ~"], { encoding: "utf8", env: { ...process.env, HOME: tmpRoot() } });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /is not a version/);
});

test("Windows install: an ASCII folder, .cmd files that find their install from their own folder, the older CrowdCode™ folder removed", async () => {
  const fs = await import("node:fs");
  const ps1 = fs.readFileSync(new URL("../scripts/install.ps1", import.meta.url), "utf8");
  assert.match(ps1, /Join-Path \$env:LOCALAPPDATA "Programs\\CrowdCode" \}/);
  assert.doesNotMatch(ps1.split("\n").filter((l) => /Prefix =/.test(l)).join("\n"), /™/);
  assert.match(ps1, /node `"%~dp0\$rel`" %\*/, "the .cmd names its install relative to itself (%~dp0)");
  assert.doesNotMatch(ps1, /node `"\$entry`"/, "no absolute path written into the ASCII .cmd");
  assert.match(ps1, /Remove-OldPrefix/);
  const { scriptPrefix } = await import("../src/postinstall.mjs");
  assert.doesNotMatch(scriptPrefix({ env: { LOCALAPPDATA: "C:/L" }, platform: "win32", home: "C:/h" }), /™/);
});

test("no ™ in any file or folder CrowdCode™ installs, on any OS (it breaks in ASCII scripts and code pages)", async () => {
  const fs = await import("node:fs");
  const { createRequire } = await import("node:module");
  const { SHORTCUT_NAME } = createRequire(import.meta.url)("../installer/win-setup.cjs");
  assert.equal(SHORTCUT_NAME, "CrowdCode.lnk");
  const { scriptPrefix, appFolder } = await import("../src/postinstall.mjs");
  for (const platform of ["win32", "darwin", "linux"]) {
    assert.doesNotMatch(scriptPrefix({ env: { LOCALAPPDATA: "C:/L" }, platform, home: "/h" }), /™/, platform);
    assert.doesNotMatch(appFolder({ env: { LOCALAPPDATA: "C:/L" }, platform, home: "/h" }), /™/, platform);
  }
  const build = fs.readFileSync(new URL("../installer/build.mjs", import.meta.url), "utf8");
  assert.match(build, /"CrowdCode\.app"/);
  assert.match(build, /"-V", "CrowdCode"/);
});

test("Windows uninstall: everything CrowdCode™ installed is listed for removal; data only on request; never a project or a model kept elsewhere", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { createRequire } = await import("node:module");
  const { tmpRoot } = await import("./helpers.mjs");
  const { leftovers } = createRequire(import.meta.url)("../installer/win-setup.cjs");
  const home = tmpRoot();
  const env = { LOCALAPPDATA: path.join(home, "L"), APPDATA: path.join(home, "R") };
  const models = path.join(home, "models");
  fs.mkdirSync(path.join(env.APPDATA, "crowdcode"), { recursive: true });
  fs.writeFileSync(path.join(env.APPDATA, "crowdcode", "config.json"), JSON.stringify({ servers: [{ model: path.join(models, "Qwen2.5-Coder-7B-Instruct-GGUF", "q4.gguf") }, { model: path.join(home, "projects", "mine", "model.gguf") }] }));
  const plan = leftovers(path.join(env.LOCALAPPDATA, "CrowdCode"), env, home);
  for (const f of [path.join(env.LOCALAPPDATA, "CrowdCode"), path.join(env.LOCALAPPDATA, "Programs", "CrowdCode"), path.join(env.LOCALAPPDATA, "Programs", "CrowdCode\u2122"), path.join(home, ".local", "share", "crowdcode")]) {
    assert.ok(plan.program.includes(f), `program: ${f}`);
  }
  assert.ok(plan.data.includes(path.join(env.APPDATA, "crowdcode")));
  assert.ok(plan.data.includes(path.join(home, ".local", "state", "crowdcode")));
  assert.ok(plan.data.includes(path.join(models, "Qwen2.5-Coder-7B-Instruct-GGUF")), "a model it downloaded");
  assert.ok(![...plan.program, ...plan.data].some((f) => f.includes("projects")), "a model kept elsewhere, and projects, are never removed");
  assert.ok(!plan.data.includes(models), "the models folder itself only goes when left empty");
  assert.deepEqual(plan.pathDirs, [path.join(env.LOCALAPPDATA, "Programs", "CrowdCode", "bin"), path.join(env.LOCALAPPDATA, "Programs", "CrowdCode\u2122", "bin")]);
});
