// Enclawed's second factor for what the person protects (/factor): off by default,
// checked by Enclawed's gate when on, and needed to turn it off.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { factorCommand, loadFactorScopes, requireFactor, saveFactorScopes } from "../src/second-factor.mjs";
import { personShell } from "../src/person-shell.mjs";
import { silentUi, tmpRoot } from "./helpers.mjs";

const fakeEngine = ({ enrolled = true, passes = true } = {}) => {
  const calls = [];
  const records = [];
  return {
    calls,
    records,
    secondFactor: async (purpose, detail) => {
      calls.push([purpose, detail]);
      if (!passes) {
        throw Object.assign(new Error("no key answered"), { code: "no-device" });
      }
      return { via: "fido2" };
    },
    factorStatus: async () => ({ credentials: enrolled ? [{ label: "primary", kind: "fido2" }] : [], deviceFactor: null }),
    record: async (t, p) => records.push([t, p]),
  };
};

test("second factor: off by default; when on, Enclawed's gate is asked with the scope's purpose", async () => {
  const env = { CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  const e = fakeEngine();
  assert.equal(await requireFactor(e, "commands", "?ls", { env }), null);
  assert.equal(e.calls.length, 0, "nothing asked while off");
  saveFactorScopes(["commands", "undo"], env);
  assert.deepEqual(loadFactorScopes(env), ["commands", "undo"]);
  await requireFactor(e, "commands", "?ls", { env });
  await requireFactor(e, "undo", "/undo", { env });
  assert.equal(await requireFactor(e, "always", "x", { env }), null);
  assert.deepEqual(e.calls, [
    ["admin", "?ls"],
    ["history-restore", "/undo"],
  ]);
  await assert.rejects(requireFactor(fakeEngine({ passes: false }), "commands", "?ls", { env }), /second factor was not given \(no-device\)/);
});

test("second factor: /factor on needs one enrolled; /factor off needs the factor itself", async () => {
  const env = { CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  const none = await factorCommand(["on", "commands"], { engine: fakeEngine({ enrolled: false }), env });
  assert.match(none.join("\n"), /no second factor is enrolled/);
  assert.deepEqual(loadFactorScopes(env), []);
  const e = fakeEngine();
  await factorCommand(["on", "all"], { engine: e, env });
  assert.deepEqual(loadFactorScopes(env).sort(), ["always", "commands", "launch", "undo"]);
  const kept = await factorCommand(["off", "commands"], { engine: fakeEngine({ passes: false }), env });
  assert.match(kept.join("\n"), /left on/);
  assert.ok(loadFactorScopes(env).includes("commands"));
  const off = fakeEngine();
  await factorCommand(["off", "commands"], { engine: off, env });
  assert.deepEqual(off.calls[0][0], "disable-protection");
  assert.ok(!loadFactorScopes(env).includes("commands"));
  assert.match((await factorCommand([], { engine: e, env })).join("\n"), /primary \(fido2\)[\s\S]*on +always/);
});

test("second factor: a ?command it protects does not run without it, and the refusal is recorded", async () => {
  const records = [];
  let ran = false;
  const engine = {
    projectDir: tmpRoot(),
    actor: { sessionId: "s", subagentId: null },
    approvalRoute: "person",
    personTurn() {},
    decide: async () => ({ outcome: "allow", answer: "allow", codes: ["person-requested-verbatim"], reason: "Enclawed: approved" }),
    post: async () => ((ran = true), {}),
    record: async (type, payload) => records.push([type, payload]),
  };
  const r = await personShell("ls", { engine, ui: silentUi(), testCmd: "true", confirm: async () => Promise.reject(new Error("Enclawed's second factor was not given (no-device)")) });
  assert.equal(r.ran, false);
  assert.equal(ran, false);
  assert.ok(records[0][1].codes.includes("second-factor-not-given"));
});

test("second factor: an authenticator app (Enclawed 2.0.21) is listed and counts", async () => {
  const { describeFactors, factorAvailable } = await import("../src/second-factor.mjs");
  const st = { credentials: [], totp: [{ id: "0a1b2c3d", label: "phone", counted: true }], deviceFactor: null };
  assert.deepEqual(describeFactors(st), ["phone (authenticator app)"]);
  assert.equal(await factorAvailable({ factorStatus: async () => st }), true);
  const off = { ...st, totp: [{ ...st.totp[0], counted: false }] };
  assert.deepEqual(describeFactors(off), ["phone (authenticator app, not counted here)"]);
  assert.equal(await factorAvailable({ factorStatus: async () => off }), false);
  assert.equal(await factorAvailable({ factorStatus: async () => ({ credentials: [], deviceFactor: null }) }), false);
});
