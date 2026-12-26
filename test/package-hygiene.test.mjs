import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

// Malware scanners (Datadog's GuardDog among them) flag npm lifecycle hooks, a shell command
// piped from a download, and destructive command text. CrowdCode™ ships none of them.
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("the package has no npm lifecycle hooks at all (install, pack or publish)", () => {
  const hooks = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "prepack", "postpack", "prepublishOnly", "publish", "postpublish", "preuninstall", "uninstall", "postuninstall"];
  assert.deepEqual(Object.keys(pkg.scripts ?? {}).filter((k) => hooks.includes(k)), []);
});

test("no shipped source tells anyone to pipe a download into a shell, or names a delete-everything command", () => {
  const shipped = ["bin/crowdcode.mjs", ...fs.readdirSync(new URL("../src", import.meta.url), { recursive: true }).filter((f) => f.endsWith(".mjs")).map((f) => `src/${f}`)];
  for (const f of shipped) {
    const text = fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /curl\s[^\n|]*\|\s*(?:ba)?sh\b/, `${f} pipes a download into a shell`);
    assert.doesNotMatch(text, /rm -rf \/(?![\w.$])/, `${f} names rm -rf /`);
  }
});
