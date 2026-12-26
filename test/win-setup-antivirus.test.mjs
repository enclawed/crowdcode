import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { ensureNode } = require("../installer/win-setup.cjs");

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-winsetup-"));
  const body = Buffer.from("a stand-in for node-v24-win-x64.zip");
  const cfg = { nodeVersion: "v24.0.0", arch: "x64", mirror: "https://nodejs.example", sha256: crypto.createHash("sha256").update(body).digest("hex"), antivirusWaits: [0, 1, 1, 1], antivirusPollMs: 1 };
  const fetchFile = async (_url, to) => fs.writeFileSync(to, body);
  return { dir, cfg, fetchFile, logs: [] };
}

test("node.exe removed right after unpacking (an antivirus checking the setup) is unpacked again until it stays", async () => {
  const { dir, cfg, fetchFile, logs } = setup();
  let n = 0;
  const extract = (_zip, dest) => {
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "npm.cmd"), "");
    if (++n >= 3) {
      fs.writeFileSync(path.join(dest, "node.exe"), "MZ");
    }
  };
  const exe = await ensureNode(dir, cfg, (l) => logs.push(l), { extract, fetchFile });
  assert.equal(exe, path.join(dir, "node", "node.exe"));
  assert.ok(fs.existsSync(exe));
  assert.equal(n, 3);
  assert.ok(logs.some((l) => /removed right after unpacking/.test(l)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the zip taken too is downloaded again and checked against its SHA-256", async () => {
  const { dir, cfg, fetchFile } = setup();
  let fetched = 0;
  let n = 0;
  const extract = (zip, dest) => {
    fs.mkdirSync(dest, { recursive: true });
    if (++n === 1) {
      fs.rmSync(zip);
      return;
    }
    fs.writeFileSync(path.join(dest, "node.exe"), "MZ");
  };
  await ensureNode(dir, cfg, () => {}, { extract, fetchFile: async (u, to) => (fetched++, fetchFile(u, to)) });
  assert.equal(fetched, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("when node.exe never stays, the error names the antivirus, not the internet connection", async () => {
  const { dir, cfg, fetchFile } = setup();
  const extract = (_zip, dest) => fs.mkdirSync(dest, { recursive: true });
  await assert.rejects(ensureNode(dir, cfg, () => {}, { extract, fetchFile }), (err) => err.antivirus === true && /antivirus such as Norton/.test(err.message));
  fs.rmSync(dir, { recursive: true, force: true });
});
