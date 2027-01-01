// The screen lock and the launch check: Enclawed's second factor opens them;
// CrowdCode™ only hides and holds the session meanwhile.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import test from "node:test";
import { createScreenLock, renderFrame } from "../src/screen-lock.mjs";
import { DEFAULT_LOCK_MINUTES, factorName, launchGate, loadFactorStore, loadLockMinutes, saveFactorScopes, saveLockMinutes } from "../src/second-factor.mjs";
import { factorStoreOf } from "../src/engine.mjs";
import fs from "node:fs";
import { tmpRoot } from "./helpers.mjs";

function terminal() {
  const stdin = new EventEmitter();
  const shown = [];
  const stdout = new EventEmitter();
  stdout.columns = 60;
  stdout.rows = 20;
  stdout.write = (s) => (shown.push(String(s)), true);
  return { stdin, stdout, shown };
}
const key = (stdin, name, str = undefined) => stdin.emit("keypress", str, { name });
const tick = () => new Promise((r) => setTimeout(r, 5));

test("screen lock: the session is hidden and held, keys go to the lock only, Enclawed's factor opens it", async () => {
  const { stdin, stdout, shown } = terminal();
  const sessionKeys = [];
  stdin.on("keypress", (s, k) => sessionKeys.push(k.name));
  let attempts = 0;
  const events = [];
  const lock = createScreenLock({
    stdin,
    stdout,
    fps: 50,
    factorName: () => "your Enclaweder's code",
    unlock: async (io) => {
      attempts++;
      const code = await io.readCode("Enclaweder: ");
      if (code !== "123456") {
        throw new Error("the code was not right");
      }
    },
    onLock: () => events.push("lock"),
    onUnlock: () => events.push("unlock"),
  });
  lock.lock();
  assert.equal(lock.locked, true);
  assert.ok(shown.join("").includes("\u001b[?1049h"), "the terminal's other screen");
  assert.ok(shown.join("").includes("is locked"));
  assert.ok(shown.join("").includes("Enter: unlock with your Enclaweder's code"));
  // What the session writes now waits.
  stdout.write("task output while locked\n");
  assert.ok(!shown.join("").includes("task output while locked"));
  // Keys go to the lock only: Ctrl+C reaches nothing.
  stdin.emit("keypress", "\u0003", { name: "c", ctrl: true });
  assert.deepEqual(sessionKeys, []);
  // A wrong code: still locked.
  key(stdin, "return");
  await tick();
  for (const d of "999999") {
    key(stdin, d, d);
  }
  key(stdin, "return");
  await tick();
  assert.equal(lock.locked, true);
  assert.match(shown.at(-1), /not unlocked: the code was not right/);
  assert.ok(!shown.join("").includes("999999"), "the code typed is never shown");
  // The right code: unlocked; the held output comes back; the session's keys again.
  key(stdin, "return");
  await tick();
  for (const d of "123456") {
    key(stdin, d, d);
  }
  key(stdin, "return");
  await tick();
  assert.equal(lock.locked, false);
  assert.equal(attempts, 2);
  assert.ok(shown.join("").includes("\u001b[?1049l"), "back to the session's screen");
  assert.equal(shown.at(-1), "task output while locked\n");
  key(stdin, "a", "a");
  assert.deepEqual(sessionKeys, ["a"]);
  assert.deepEqual(events, ["lock", "unlock"]);
});

test("screen lock: Esc cancels a code; the frame fills the screen and centres the panel", async () => {
  const { stdin, stdout, shown } = terminal();
  const lock = createScreenLock({ stdin, stdout, fps: 50, unlock: async (io) => ((await io.readCode("code: ")) ? undefined : Promise.reject(new Error("no code was entered"))) });
  lock.lock();
  key(stdin, "return");
  await tick();
  key(stdin, "escape");
  await tick();
  assert.equal(lock.locked, true);
  assert.match(shown.at(-1), /no code was entered/);
  const frame = renderFrame({ cols: 40, rows: 12, drops: [], panel: [{ text: "locked" }], color: false });
  const rows = frame.split("\n");
  assert.equal(rows.length, 12);
  assert.ok(rows.every((r) => [...r].length === 40));
  assert.ok(rows.some((r) => r.includes("│") && r.includes("locked")));
});

test("launch: off by default; when on, Enclawed's session start; a warning when nothing is enrolled; a refusal stops", async () => {
  const off = { CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  const env = { CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  saveFactorScopes(["launch"], env);
  const seen = [];
  const engine = (enrolled, device, ok = true) => ({
    factorStatus: async () => ({ credentials: enrolled ? [{ label: "laptop", kind: "passkey" }] : [], deviceFactor: null }),
    device: () => (device ? { kind: "device-totp" } : null),
    activate: async (o) => {
      seen.push(o);
      if (!ok) {
        throw Object.assign(new Error("no authenticator code was entered"), { code: "verification-failed" });
      }
      return { via: device ? "device-totp" : "passkey" };
    },
  });
  assert.deepEqual(await launchGate(engine(true, true), { env: off }), { ok: true, skipped: true, off: true }, "off by default");
  assert.equal(seen.length, 0);
  const none = await launchGate(engine(false, false), { env });
  assert.equal(none.ok, true, "nothing enrolled: it starts, so the person can enroll or turn it off");
  assert.match(none.warning, /no second factor is enrolled/);
  assert.equal(seen.length, 0, "nothing to ask, nothing asked");
  assert.deepEqual(await launchGate(engine(true, false), { env, detail: "CrowdCode™ in /p" }), { ok: true, via: "passkey" });
  assert.equal(seen[0].detail, "CrowdCode™ in /p");
  assert.deepEqual(await launchGate(engine(false, true), { env }), { ok: true, via: "device-totp" }, "an Enclaweder alone is enough to ask");
  const no = await launchGate(engine(true, true, false), { env });
  assert.equal(no.ok, false);
  assert.match(no.message, /Enclawed did not start the session \(verification-failed\)/);
  assert.equal(await factorName(engine(false, true)), "your Enclaweder's code");
  assert.equal(await factorName(engine(true, false)), "your passkey");
});

test("screen lock: never by itself unless the person sets a time", () => {
  const env = { CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  assert.equal(DEFAULT_LOCK_MINUTES, null);
  assert.equal(loadLockMinutes(env), null);
  saveLockMinutes(5, env);
  assert.equal(loadLockMinutes(env), 5);
  saveLockMinutes(null, env);
  assert.equal(loadLockMinutes(env), null);
});

test("enrollment: Enclawed's own, else Enclawed Code's; or the one the person chose, for one sign-in across Enclawed systems", async () => {
  const base = tmpRoot();
  const put = (dir, rpId, n) => {
    fs.mkdirSync(path.join(dir, "auth"), { recursive: true });
    fs.writeFileSync(path.join(dir, "auth", "factors.json"), JSON.stringify({ v: 1, rpId, n }));
  };
  put(path.join(base, "claude-code"), "enclawde.local", 1);
  put(path.join(base, "other-system"), "other.local", 1);
  // A stand-in for Enclawed's status: the credentials a store holds.
  const fw = (ownCount) => ({
    secondFactorStatus: async ({ stateDir, rpId }) => {
      if (!stateDir) {
        return { dir: path.join(base, "auth"), credentials: Array(ownCount).fill({}) };
      }
      const j = JSON.parse(fs.readFileSync(path.join(stateDir, "auth", "factors.json"), "utf8"));
      if (rpId !== j.rpId) {
        throw new Error("belongs to another relying party");
      }
      return { dir: path.join(stateDir, "auth"), credentials: Array(j.n).fill({}) };
    },
  });
  assert.equal((await factorStoreOf(fw(1), {}, "auto")).source, "enclawed", "Enclawed's own when it has one");
  const code = await factorStoreOf(fw(0), {}, "auto");
  assert.deepEqual(code, { stateDir: path.join(base, "claude-code"), rpId: "enclawde.local", source: "enclawed-code" }, "else Enclawed Code's, under its relying party");
  assert.equal((await factorStoreOf(fw(0), {}, "enclawed")).source, "enclawed", "chosen: the shared one, even when empty");
  const other = await factorStoreOf(fw(1), {}, path.join(base, "other-system"));
  assert.equal(other.rpId, "other.local");
  assert.equal(loadFactorStore({ CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "c") }), "auto");
});
