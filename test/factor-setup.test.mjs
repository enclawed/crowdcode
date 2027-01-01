import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { ensureFidoTools, factorStep, loadFactorScopes } from "../src/second-factor.mjs";
import { tmpRoot } from "./helpers.mjs";

const fakeFw = (credentials = []) => ({ secondFactorStatus: async () => ({ credentials, totp: [], dir: "/x/auth" }) });

test("setup's second factor: a passkey (recommended), optionally a FIDO2 key; the first one turns on the check at start, 'always' and /undo", async () => {
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  const asked = [];
  const enrolled = [];
  const r = await factorStep({ env, fw: fakeFw(), say: () => {}, yes: async (q, d) => (asked.push([q, d]), true), enroll: async (kind) => (enrolled.push(kind), { ok: true, text: `${kind} ok` }) });
  assert.deepEqual(enrolled, ["passkey", "key"]);
  assert.match(asked[0][0], /passkey .*Recommended/);
  assert.equal(asked[0][1], true, "a passkey is the default yes");
  assert.match(asked[1][0], /FIDO2 security key .*Optional/);
  assert.equal(asked[1][1], false, "the security key is opt-in");
  assert.equal(r.enrolled, 2);
  assert.deepEqual(loadFactorScopes(env).sort(), ["always", "launch", "undo"]);
});

test("setup's second factor with one enrolled already: adding is offered (Enclawed asks the enrolled one first), nothing is changed by default", async () => {
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  const asked = [];
  const r = await factorStep({ env, fw: fakeFw([{ id: "c1", label: "laptop", kind: "passkey" }]), say: () => {}, yes: async (q, d) => (asked.push([q, d]), false), enroll: async () => assert.fail("not without a yes") });
  assert.equal(asked.length, 1);
  assert.match(asked[0][0], /Add another .*Enclawed asks for one you have first/);
  assert.equal(r.enrolled, 1);
});

test("a FIDO2 key needs libfido2's tools: present, installed with a yes (Homebrew without sudo), or said plainly", async () => {
  assert.equal(await ensureFidoTools({ yes: async () => assert.fail(), say: () => {}, which: (n) => n === "fido2-token" }), true);
  let ran = null;
  let have = false;
  const ok = await ensureFidoTools({ yes: async () => true, say: () => {}, which: (n) => (n === "fido2-token" ? have : n === "apt-get"), run: async (cmd, args) => ((ran = [cmd, ...args]), (have = true), 0) });
  assert.equal(ok, process.platform !== "win32");
  if (process.platform !== "win32" && !(typeof process.getuid === "function" && process.getuid() === 0)) {
    assert.deepEqual(ran, ["sudo", "apt-get", "install", "-y", "fido2-tools"]);
  }
  assert.equal(await ensureFidoTools({ yes: async () => false, say: () => {}, which: (n) => n === "apt-get" }), false, "no install without a yes");
});

test("with an Enclaweder: its authenticator code is the second factor; no FIDO2 key is offered, a passkey only as an optional backup", async () => {
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  const asked = [];
  const r = await factorStep({ env, fw: fakeFw(), enclaweder: true, say: () => {}, yes: async (q, d) => (asked.push([q, d]), false), enroll: async () => assert.fail("nothing without a yes") });
  assert.equal(asked.length, 1);
  assert.match(asked[0][0], /passkey .*backup .*Optional/);
  assert.equal(asked[0][1], false);
  assert.ok(!asked.some(([q]) => /FIDO2/.test(q)));
  assert.equal(r.device, true);
  assert.deepEqual(loadFactorScopes(env).sort(), ["always", "launch", "undo"]);
});
