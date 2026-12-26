import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cloudFolder, manifestOf, readProjectFile } from "../src/project-state.mjs";
import { tmpRoot } from "./helpers.mjs";

test("project files in cloud storage: a read that times out is tried again, then named with what to do", () => {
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
    // One timeout, then the file arrives: the manifest is made as usual.
    assert.ok(manifestOf(root)["a.txt"].sha256);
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
