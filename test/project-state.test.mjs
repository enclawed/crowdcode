import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cloudFolder, manifestOf, readProjectFile } from "../src/project-state.mjs";
import { tmpRoot } from "./helpers.mjs";

test("project files in cloud storage: a read that times out is tried again, then named with what to do", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "a.txt"), "hello");
  const real = fs.readFileSync;
  let fails = 1;
  fs.readFileSync = function (p, ...rest) {
    if (String(p).endsWith("a.txt") && fails-- > 0) {
      throw Object.assign(new Error("ETIMEDOUT: connection timed out, read"), { code: "ETIMEDOUT" });
    }
    return real.call(this, p, ...rest);
  };
  try {
    // One timeout, then the file arrives: the manifest is made as usual (it reads without blocking).
    const realAsync = fs.promises.readFile;
    let asyncFails = 1;
    fs.promises.readFile = function (p, ...rest) {
      if (String(p).endsWith("a.txt") && asyncFails-- > 0) {
        return Promise.reject(Object.assign(new Error("ETIMEDOUT: connection timed out, read"), { code: "ETIMEDOUT" }));
      }
      return realAsync.call(this, p, ...rest);
    };
    try {
      assert.ok((await manifestOf(root))["a.txt"].sha256);
      assert.equal(asyncFails, -1, "the timed-out read was tried again (read twice)");
    } finally {
      fs.promises.readFile = realAsync;
    }
    fails = 99;
    assert.throws(() => readProjectFile(path.join(root, "a.txt"), root, { waitsMs: [1] }), (err) => err.code === "ETIMEDOUT" && /could not read a\.txt \(ETIMEDOUT\)/.test(err.message));
    // Other errors are not retried.
    assert.throws(() => readProjectFile(path.join(root, "missing.txt"), root, { waitsMs: [] }), { code: "ENOENT" });
  } finally {
    fs.readFileSync = real;
  }
  assert.equal(cloudFolder("/srv/x/Library/CloudStorage/OneDrive-Contoso/p", { env: {} }), "OneDrive");
  assert.equal(cloudFolder("/srv/x/Library/Mobile Documents/com~apple~CloudDocs/p", { env: {} }), "iCloud Drive");
  assert.equal(cloudFolder("D:\\Work\\p", { env: { OneDrive: "D:\\Work" } }), "OneDrive");
  assert.equal(cloudFolder("/srv/x/project", { env: {} }), null);
});

test("the project manifest never holds the session: it reads without blocking, and after the first pass only files that changed", async () => {
  const root = tmpRoot();
  for (let d = 0; d < 40; d++) {
    fs.mkdirSync(path.join(root, `m${d}`));
    for (let f = 0; f < 100; f++) {
      fs.writeFileSync(path.join(root, `m${d}`, `f${f}.js`), `export const v = ${d * 100 + f};\n`.repeat(20));
    }
  }
  // A slow disk (a Windows drive under WSL, a network folder): every read takes a while.
  const realRead = fs.promises.readFile;
  fs.promises.readFile = async function (...a) {
    await new Promise((r) => setTimeout(r, 2));
    return realRead.apply(this, a);
  };
  let ticks = 0;
  let maxGap = 0;
  let last = Date.now();
  const t = setInterval(() => {
    const now = Date.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    ticks++;
  }, 10);
  let reads = 0;
  let first;
  try {
    first = await manifestOf(root, { onRead: () => reads++ });
  } finally {
    clearInterval(t);
    fs.promises.readFile = realRead;
  }
  assert.equal(Object.keys(first).length, 4000);
  assert.equal(reads, 4000, "the first manifest reads every file");
  assert.ok(ticks > 10, `the session kept running while the manifest was made (${ticks} ticks)`);
  assert.ok(maxGap < 1000, `never held for long (longest pause ${maxGap} ms)`);
  // The same project again, one file changed: only that one is read.
  fs.writeFileSync(path.join(root, "m3", "f7.js"), "changed\n");
  const changed = [];
  const second = await manifestOf(root, { onRead: (r) => changed.push(r) });
  assert.deepEqual(changed, ["m3/f7.js"]);
  assert.notEqual(second["m3/f7.js"].sha256, first["m3/f7.js"].sha256);
  assert.equal(second["m1/f1.js"].sha256, first["m1/f1.js"].sha256);
  // Content changed with the same size and modification time (as a tool can set it): the change time still moves, so it is read.
  const f = path.join(root, "m5", "f5.js");
  const st = fs.statSync(f);
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("5", "6"));
  fs.utimesSync(f, st.atime, st.mtime);
  const again = [];
  const third = await manifestOf(root, { onRead: (r) => again.push(r) });
  assert.deepEqual(again, ["m5/f5.js"]);
  assert.notEqual(third["m5/f5.js"].sha256, first["m5/f5.js"].sha256);
});
