// The desktop app (installer/): where it lives on each system, its page's server
// (secret, cookie, Host, Origin), reading the `ccode web` address, the Node.js
// download checked against the SHA-256 written in at build time, and the Windows
// program's subsystem.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { posixLauncherScript } from "../installer/build.mjs";
import { appDir, compareVersions, npmCliFor, parseSessionUrl, redact, startAppServer, versionOfPackageFile } from "../installer/launcher.mjs";
import { getSubsystem, icnsFile, iconGroup, iconImage, peLayout, replaceIcon, setSubsystem, stripSignature } from "../installer/pe.mjs";
import { tmpRoot } from "./helpers.mjs";

const require = createRequire(import.meta.url);
const winSetup = require("../installer/win-setup.cjs");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

test("launcher: the app's folder on each system, never the terminal installers' folders", () => {
  const home = path.join(path.sep, "h", "pat");
  assert.equal(appDir({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\pat\\AppData\\Local" }, home }), "C:\\Users\\pat\\AppData\\Local\\CrowdCode");
  assert.equal(appDir({ platform: "darwin", env: {}, home: "/h/pat" }), "/h/pat/Library/Application Support/CrowdCode");
  assert.equal(appDir({ platform: "linux", env: {}, home: "/h/pat" }), "/h/pat/.local/share/crowdcode-app");
  assert.equal(appDir({ platform: "linux", env: { XDG_DATA_HOME: "/data" }, home: "/h/pat" }), "/data/crowdcode-app");
  assert.equal(appDir({ platform: "linux", env: { CROWDCODE_APP_DIR: "/t/app" }, home: "/h/pat" }), path.resolve("/t/app"));
  for (const p of ["win32", "darwin", "linux"]) {
    const d = appDir({ platform: p, env: { LOCALAPPDATA: "C:\\L" }, home: "/h/pat" });
    assert.ok(!/Programs|\.local\/share\/crowdcode$/.test(d), d);
  }
  // npm comes with the app's own Node.js (the official archives' layout).
  assert.equal(npmCliFor("C:\\A\\node\\node.exe", { platform: "win32", env: {}, exists: () => true }), "C:\\A\\node\\node_modules\\npm\\bin\\npm-cli.js");
  assert.equal(npmCliFor("/a/node/bin/node", { platform: "darwin", env: {}, exists: () => true }), "/a/node/lib/node_modules/npm/bin/npm-cli.js");
  assert.equal(winSetup.appDirOf([], { LOCALAPPDATA: "C:\\L" }).endsWith("CrowdCode"), true);
  assert.equal(winSetup.appDirOf(["--app-dir", "/t/x"], {}), path.resolve("/t/x"));
});

test("launcher: the session's address in what `ccode web` printed", () => {
  const out = "\n  \u001b[1mCrowdCode™ in your browser:\u001b[0m http://127.0.0.1:41234/?t=abc_DEF-123\n  (this address carries this session's secret)\n";
  assert.equal(parseSessionUrl(out), "http://127.0.0.1:41234/?t=abc_DEF-123");
  assert.equal(parseSessionUrl("  CrowdCode™ in your browser: https://192.168.1.5:8443/?t=x\n"), "https://192.168.1.5:8443/?t=x");
  assert.equal(parseSessionUrl("crowdcode: starting\n"), null);
  assert.equal(parseSessionUrl("  CrowdCode™ in your browser: "), null);
  // and the log never keeps a secret
  assert.equal(redact("open http://127.0.0.1:1/?t=s3cret now"), "open http://127.0.0.1:1/?t=… now");
});

test("launcher: versions compare, and a package file's version is read without tools", () => {
  assert.equal(compareVersions("1.0.10", "1.0.9"), 1);
  assert.equal(compareVersions("1.0.4", "1.0.4"), 0);
  assert.equal(compareVersions("1.0.4-rc.1", "1.0.4"), -1);
  assert.equal(compareVersions("v2.0.0", "1.9.9"), 1);
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, "package"));
  fs.writeFileSync(path.join(root, "package", "package.json"), JSON.stringify({ name: "enclawed-crowdcode", version: "9.8.7" }));
  execFileSync("tar", ["-czf", path.join(root, "p.tgz"), "-C", root, "package"]);
  assert.equal(versionOfPackageFile(path.join(root, "p.tgz")), "9.8.7");
});

function request(port, { method = "GET", path: p = "/", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("launcher: the page's server refuses requests without the secret, under another name, or from another page", async () => {
  const token = "tok_0123456789abcdef";
  let done = 0;
  const srv = await startAppServer({
    token,
    assets: { "index.html": Buffer.from("<!doctype html><title>CrowdCode™</title>"), "app.js": Buffer.from("1") },
    get: { state: async () => ({ ok: "state" }) },
    post: { quit: async () => ({ quit: ++done }) },
  });
  try {
    const { port } = srv;
    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=tok_/);
    // no cookie: nothing
    assert.equal((await request(port, { path: "/api/state" })).status, 401);
    assert.equal((await request(port, { path: "/" })).status, 401);
    // a wrong secret
    assert.equal((await request(port, { path: "/?t=nope" })).status, 403);
    // the right one: a cookie only this page reads, and a clean address
    const r = await request(port, { path: `/?t=${token}` });
    assert.equal(r.status, 303);
    assert.equal(r.headers.location, "/");
    const set = String(r.headers["set-cookie"]);
    assert.match(set, /HttpOnly/);
    assert.match(set, /SameSite=Strict/);
    const cookie = set.split(";")[0];
    assert.equal(cookie, `crowdcode_app=${token}`);
    // signed in
    const page = await request(port, { path: "/", headers: { cookie } });
    assert.equal(page.status, 200);
    assert.ok(!/unsafe-inline/.test(page.headers["content-security-policy"]));
    assert.match(page.headers["content-security-policy"], /script-src 'self'/);
    assert.deepEqual(JSON.parse((await request(port, { path: "/api/state", headers: { cookie } })).body), { ok: "state" });
    // a wrong cookie
    assert.equal((await request(port, { path: "/api/state", headers: { cookie: "crowdcode_app=other" } })).status, 401);
    // another name (DNS rebinding)
    assert.equal((await request(port, { path: "/api/state", headers: { cookie, host: "evil.example" } })).status, 421);
    // an action needs this page's header, and no other page's Origin
    assert.equal((await request(port, { method: "POST", path: "/api/quit", headers: { cookie } })).status, 403);
    assert.equal((await request(port, { method: "POST", path: "/api/quit", headers: { cookie, "x-crowdcode": "1", origin: "http://evil.example" } })).status, 403);
    assert.equal((await request(port, { method: "POST", path: "/api/quit", headers: { cookie, "x-crowdcode": "1", origin: "null" } })).status, 403);
    assert.equal((await request(port, { method: "POST", path: "/api/quit", headers: { "x-crowdcode": "1" } })).status, 401);
    assert.equal(done, 0);
    const ok = await request(port, { method: "POST", path: "/api/quit", headers: { cookie, "x-crowdcode": "1", origin: `http://127.0.0.1:${port}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { quit: 1 });
    assert.equal((await request(port, { method: "POST", path: "/api/nothing", headers: { cookie, "x-crowdcode": "1" } })).status, 404);
    assert.equal((await request(port, { method: "POST", path: "/api/quit", headers: { cookie, "x-crowdcode": "1" }, body: "{not json" })).status, 400);
    // a second launch asks whether this is the app (nothing else is answered without the cookie)
    assert.equal(JSON.parse((await request(port, { path: "/ping" })).body).app, "crowdcode");
  } finally {
    await srv.close();
  }
});

test("launcher: a Node.js download is used only with the SHA-256 written in at build time (Windows setup)", () => {
  const root = tmpRoot();
  const good = path.join(root, "node.zip");
  fs.writeFileSync(good, "the real archive");
  const want = sha256(Buffer.from("the real archive"));
  assert.equal(winSetup.verifyFile(good, want), true);
  fs.writeFileSync(good, "a swapped archive");
  assert.throws(() => winSetup.verifyFile(good, want), (e) => e.code === "EHASH" && /does not match its expected fingerprint/.test(e.message));
  assert.throws(() => winSetup.verifyFile(good, ""), /no expected fingerprint/);
});

function scriptCase(target) {
  const root = tmpRoot();
  const v = "v22.0.0-test";
  const plat = target === "macos" ? "darwin" : "linux";
  // macOS asks sysctl (absent here: an Intel Mac); Linux asks uname.
  const arch = target === "macos" ? "x64" : { x86_64: "x64", amd64: "x64", aarch64: "arm64", arm64: "arm64" }[execFileSync("uname", ["-m"], { encoding: "utf8" }).trim()];
  // A stand-in Node.js archive whose "node" records that it ran, and with what.
  const src = path.join(root, "src", `node-${v}-${plat}-${arch}`);
  fs.mkdirSync(path.join(src, "bin"), { recursive: true });
  fs.writeFileSync(path.join(src, "bin", "node"), `#!/bin/sh\necho "ran $*" > "${path.join(root, "ran.txt")}"\n`, { mode: 0o755 });
  const mirror = path.join(root, "mirror", v);
  fs.mkdirSync(mirror, { recursive: true });
  const archive = path.join(mirror, `node-${v}-${plat}-${arch}.tar.gz`);
  execFileSync("tar", ["-czf", archive, "-C", path.dirname(src), path.basename(src)]);
  const real = sha256(fs.readFileSync(archive));
  const launcher = path.join(root, "launcher.mjs");
  fs.writeFileSync(launcher, "");
  // where the script sits: /opt/crowdcode on Linux, CrowdCode.app/Contents/MacOS on macOS
  const bin = path.join(root, "CrowdCode.app", "Contents", "MacOS");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(root, "CrowdCode.app", "Contents", "Resources"));
  const run = (hash) => {
    const script = path.join(bin, `launch-${hash.slice(0, 6)}`);
    fs.writeFileSync(script, posixLauncherScript({ os: target, nodeVersion: v, hashes: { x64: hash, arm64: hash } }), { mode: 0o755 });
    return spawnSync("bash", [script], { env: { ...process.env, CROWDCODE_APP_DIR: path.join(root, "app"), CROWDCODE_LAUNCHER: launcher, CROWDCODE_NODE_MIRROR: `file://${path.join(root, "mirror")}`, CROWDCODE_QUIET: "1", CROWDCODE_FOREGROUND: "1" }, encoding: "utf8" });
  };
  // Built for another archive: this one is refused, and nothing of it is kept or run.
  const refused = run(sha256(Buffer.from("another archive")));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /does not match its expected fingerprint/);
  assert.ok(!fs.existsSync(path.join(root, "app", "node")));
  assert.ok(!fs.existsSync(path.join(root, "app", "download")));
  assert.ok(!fs.existsSync(path.join(root, "ran.txt")));
  // The archive it was built for: unpacked, marked, and the app started with it.
  const ok = run(real);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(fs.readFileSync(path.join(root, "ran.txt"), "utf8").trim(), `ran ${launcher}`);
  assert.equal(fs.readFileSync(path.join(root, "app", "node", "crowdcode-node.txt"), "utf8").trim(), `${v} ${plat}-${arch} ${real}`);
  // Started again: no download (the mirror is gone), the same Node.js.
  fs.rmSync(path.join(root, "mirror"), { recursive: true });
  fs.rmSync(path.join(root, "ran.txt"));
  assert.equal(run(real).status, 0);
  assert.ok(fs.existsSync(path.join(root, "ran.txt")));
}

const canRunScripts = process.platform === "linux" && spawnSync("curl", ["--version"]).status === 0;

test("launcher: a Node.js download is used only with the SHA-256 written in at build time (Linux script)", { skip: canRunScripts ? false : "needs Linux and curl" }, () => {
  scriptCase("linux");
  // The script needs SHA-256s to be built at all.
  assert.throws(() => posixLauncherScript({ os: "linux", nodeVersion: "v22.0.0", hashes: { x64: "ab" } }), /no SHA-256/);
});

test("launcher: a Node.js download is used only with the SHA-256 written in at build time (macOS script, run here)", { skip: canRunScripts && fs.existsSync("/usr/bin/shasum") ? false : "needs Linux, curl and shasum" }, () => {
  scriptCase("macos");
});

/** A minimal PE header: MZ, PE signature, file header, optional header (PE32 or PE32+) with 16 data directories. */
function syntheticPe({ plus = true, subsystem = 3 } = {}) {
  const peOff = 0x80;
  const optSize = plus ? 240 : 224;
  const buf = Buffer.alloc(peOff + 24 + optSize + 64, 0xcc);
  buf.write("MZ", 0, "latin1");
  buf.writeUInt32LE(peOff, 0x3c);
  buf.write("PE\0\0", peOff, "latin1");
  buf.writeUInt16LE(plus ? 0x8664 : 0x14c, peOff + 4);
  buf.writeUInt16LE(0, peOff + 6); // no sections
  buf.writeUInt16LE(optSize, peOff + 20);
  const opt = peOff + 24;
  buf.fill(0, opt, opt + optSize);
  buf.writeUInt16LE(plus ? 0x20b : 0x10b, opt);
  buf.writeUInt16LE(subsystem, opt + 68);
  buf.writeUInt32LE(16, opt + (plus ? 108 : 92));
  return buf;
}

test("launcher: the Windows program's subsystem is set to a window program (no console)", () => {
  for (const plus of [true, false]) {
    const buf = syntheticPe({ plus });
    const before = Buffer.from(buf);
    assert.equal(getSubsystem(buf), 3);
    setSubsystem(buf, 2);
    assert.equal(getSubsystem(buf), 2);
    // only those two bytes changed
    const diff = [...buf].map((b, i) => (b !== before[i] ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(diff, [0x80 + 24 + 68]);
    assert.equal(peLayout(buf).magic, plus ? 0x20b : 0x10b);
  }
  assert.throws(() => setSubsystem(Buffer.alloc(256)), /no MZ header/);
  const notPe = syntheticPe();
  notPe.write("XX", 0x80, "latin1");
  assert.throws(() => getSubsystem(notPe), /no PE signature/);
});

test("launcher: the signature table at the end of a Windows program is removed", () => {
  const buf = syntheticPe();
  const { dirs } = peLayout(buf);
  const certAt = buf.length;
  const signed = Buffer.concat([buf, Buffer.alloc(32, 7)]);
  signed.writeUInt32LE(certAt, dirs + 32);
  signed.writeUInt32LE(32, dirs + 36);
  const out = stripSignature(signed);
  assert.equal(out.length, certAt);
  assert.equal(out.readUInt32LE(dirs + 32), 0);
  assert.equal(out.readUInt32LE(dirs + 36), 0);
  // unsigned: unchanged
  assert.equal(stripSignature(Buffer.from(buf)).length, buf.length);
});

test("launcher: the icon goes into the Windows program's own icon slots; the macOS icon file", () => {
  // A program with one section (.rsrc) holding an icon group of two 64-byte icons.
  const base = syntheticPe();
  const peOff = 0x80;
  base.writeUInt16LE(1, peOff + 6);
  const sect = peOff + 24 + 240;
  base.write(".rsrc\0\0\0", sect, "latin1");
  const RVA = 0x1000;
  const RAW = 0x400;
  const rsrc = Buffer.alloc(0x200);
  // root: type dir with RT_ICON (3) and RT_GROUP_ICON (14)
  const dir = (off, ids) => {
    rsrc.writeUInt16LE(ids.length, off + 14);
    ids.forEach(([id, target], i) => {
      rsrc.writeUInt32LE(id, off + 16 + i * 8);
      rsrc.writeUInt32LE(target, off + 20 + i * 8);
    });
  };
  const SUB = 0x80000000;
  dir(0x00, [
    [3, SUB + 0x20],
    [14, SUB + 0x70],
  ]);
  dir(0x20, [
    [1, SUB + 0x40],
    [2, SUB + 0x58],
  ]);
  dir(0x40, [[1033, 0xa0]]);
  dir(0x58, [[1033, 0xb0]]);
  dir(0x70, [[1, SUB + 0x88]]);
  dir(0x88, [[1033, 0xc0]]);
  const leaf = (off, dataOff, size) => {
    rsrc.writeUInt32LE(RVA + dataOff, off);
    rsrc.writeUInt32LE(size, off + 4);
  };
  leaf(0xa0, 0x100, 64);
  leaf(0xb0, 0x140, 64);
  leaf(0xc0, 0x180, 6 + 2 * 14);
  rsrc.writeUInt16LE(1, 0x182);
  rsrc.writeUInt16LE(2, 0x184);
  for (const [i, id] of [
    [0, 1],
    [1, 2],
  ]) {
    rsrc[0x186 + i * 14] = 16 * (i + 1);
    rsrc.writeUInt32LE(64, 0x186 + i * 14 + 8);
    rsrc.writeUInt16LE(id, 0x186 + i * 14 + 12);
  }
  base.writeUInt32LE(0x200, sect + 8);
  base.writeUInt32LE(RVA, sect + 12);
  base.writeUInt32LE(0x200, sect + 16);
  base.writeUInt32LE(RAW, sect + 20);
  const { dirs } = peLayout(base);
  base.writeUInt32LE(RVA, dirs + 16);
  base.writeUInt32LE(0x200, dirs + 20);
  const buf = Buffer.concat([base, Buffer.alloc(RAW - base.length), rsrc]);
  assert.deepEqual(
    iconGroup(buf).map((g) => g.width),
    [16, 32],
  );
  const a = Buffer.from("small png");
  const b = Buffer.from("a larger png image");
  replaceIcon(buf, [
    { size: 16, png: a },
    { size: 256, png: b },
  ]);
  const g = iconGroup(buf);
  assert.deepEqual(
    g.map((x) => [x.width, x.size]),
    [
      [256, b.length],
      [16, a.length],
    ],
  );
  assert.ok(iconImage(buf, g[0].id).equals(b));
  assert.ok(iconImage(buf, g[1].id).equals(a));
  assert.throws(() => replaceIcon(buf, [{ size: 256, png: Buffer.alloc(100) }]), /no icon slot is large enough/);
  const icns = icnsFile([
    { size: 16, png: a },
    { size: 1024, png: b },
  ]);
  assert.equal(icns.subarray(0, 4).toString("latin1"), "icns");
  assert.equal(icns.readUInt32BE(4), icns.length);
  assert.ok(icns.includes(Buffer.from("icp4")) && icns.includes(Buffer.from("ic10")));
});
