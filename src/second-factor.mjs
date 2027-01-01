// Enclawed's second factor for what the person chose to protect. By default
// nothing asks for it: the person's own commands, "always" answers and /undo
// run as Enclawed decides. With /factor on, each needs the factor first, checked
// by Enclawed's own gate (a FIDO2 security key, the computer's passkey, or the
// code an Enclaweder verifies) and audited by it. Turning protection off needs
// the factor too; turning it on needs one enrolled (enclawed auth enroll).
// The choice is kept in <config>/second-factor.json.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDirOf } from "./servers.mjs";

/** What can be protected, and the purpose Enclawed's gate records for it. */
export const SCOPES = Object.freeze({
  launch: { purpose: "session-start", what: "starting CrowdCode™ (before any model server starts)" },
  commands: { purpose: "admin", what: "your own ?commands" },
  always: { purpose: "policy-change", what: '"always" answers and /approvals forget' },
  undo: { purpose: "history-restore", what: "/undo" },
});

const file = (env) => path.join(configDirOf(env), "second-factor.json");

const readSettings = (env) => {
  try {
    const j = JSON.parse(fs.readFileSync(file(env), "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
};
const writeSettings = (env, change) => {
  const f = file(env);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${JSON.stringify({ ...readSettings(env), ...change }, null, 2)}\n`, { mode: 0o600 });
};

/** The protected scopes (a list of SCOPES keys; empty by default). */
export function loadFactorScopes(env = process.env) {
  const j = readSettings(env);
  return (Array.isArray(j.require) ? j.require : []).filter((x) => Object.hasOwn(SCOPES, x));
}

export function saveFactorScopes(scopes, env = process.env) {
  writeSettings(env, { require: [...new Set(scopes)].filter((x) => Object.hasOwn(SCOPES, x)) });
}

/** Minutes without a key before the screen locks by itself (null, the default: never; /lock after N). */
export const DEFAULT_LOCK_MINUTES = null;
export function loadLockMinutes(env = process.env) {
  const v = readSettings(env).lockAfterMinutes;
  return Number.isInteger(v) && v > 0 ? v : DEFAULT_LOCK_MINUTES;
}

/**
 * Which enrollment Enclawed's gate reads (engine.mjs factorStoreOf): "auto" (the default:
 * Enclawed's own when it has one, else Enclawed Code's), "enclawed" (the store every
 * Enclawed-based program can share), "enclawed-code", or the state folder of another
 * Enclawed-based system (its auth/ holds the store).
 */
export function loadFactorStore(env = process.env) {
  const v = readSettings(env).store;
  return typeof v === "string" && v ? v : "auto";
}
export function saveFactorStore(choice, env = process.env) {
  writeSettings(env, { store: choice });
}
export function saveLockMinutes(minutes, env = process.env) {
  writeSettings(env, { lockAfterMinutes: minutes ?? "off" });
}

/** How many second factors Enclawed counts: keys and passkeys, and authenticator apps (Enclawed 2.0.21). */
export const countedFactors = (st) => st.credentials.length + (st.totp ?? []).filter((t) => t.counted).length;

/** Whether Enclawed's gate has anything to ask: an enrolled key, passkey or authenticator app, or a connected Enclaweder. */
export async function factorAvailable(engine) {
  try {
    const st = await engine.factorStatus();
    return countedFactors(st) > 0 || Boolean(engine.device?.()) || Boolean(st.deviceFactor?.enrolled);
  } catch {
    return false;
  }
}

/** What the gate will ask, in words for the person (Enclawed asks a security key first, then a passkey, then the Enclaweder's code). */
export async function factorName(engine) {
  let st = { credentials: [] };
  try {
    st = await engine.factorStatus();
  } catch {
    // unknown: the generic words below
  }
  const kinds = new Set(st.credentials.map((c) => (c.kind === "passkey" ? "passkey" : "key")));
  if (kinds.has("key")) {
    return "your security key";
  }
  if (kinds.has("passkey")) {
    return "your passkey";
  }
  if (engine.device?.() || st.deviceFactor) {
    return "your Enclaweder's code";
  }
  return "Enclawed's second factor";
}

/**
 * At launch: Enclawed's session-start check (engine.activate), when there is a factor to ask.
 * { ok: true } to go on (skipped: nothing is enrolled and no Enclaweder is connected);
 * { ok: false, message } to stop.
 */
export async function launchGate(engine, { headless = false, io = {}, detail = "CrowdCode™ session", env = process.env } = {}) {
  // Off by default: the person turns it on with /factor on launch.
  if (!loadFactorScopes(env).includes("launch")) {
    return { ok: true, skipped: true, off: true };
  }
  if (!(await factorAvailable(engine))) {
    // Nothing could be checked: starting is the only way to fix it (enroll, or /factor off launch).
    return { ok: true, skipped: true, warning: "the launch check is on (/factor on launch), but no second factor is enrolled or connected: enroll one with enclawed auth enroll" };
  }
  try {
    const r = await engine.activate({ detail, io, headless });
    return { ok: true, via: r?.via ?? null };
  } catch (err) {
    return { ok: false, code: err.code ?? "refused", message: `Enclawed did not start the session (${err.code ?? "refused"}): ${String(err.message).split("\n")[0]}` };
  }
}

/**
 * Before a protected action: Enclawed's second factor when `scope` is protected
 * (throws with Enclawed's reason when it is not proved); nothing otherwise.
 */
export async function requireFactor(engine, scope, detail, { env = process.env, io = {} } = {}) {
  if (!loadFactorScopes(env).includes(scope)) {
    return null;
  }
  try {
    return await engine.secondFactor(SCOPES[scope].purpose, detail, io);
  } catch (err) {
    throw new Error(`Enclawed's second factor was not given (${err.code ?? "refused"}): ${String(err.message).split("\n")[0]}`);
  }
}

/** One line per enrolled factor, for /factor and doctor. */
export function describeFactors(status) {
  const lines = status.credentials.map((c) => `${c.label ?? "?"} (${c.kind ?? "security key"})`);
  for (const t of status.totp ?? []) {
    lines.push(`${t.label ?? "?"} (authenticator app${t.counted ? "" : ", not counted here"})`);
  }
  if (status.deviceFactor) {
    lines.push(`${status.deviceFactor.label} (Enclaweder code${status.deviceFactor.enrolled ? "" : ", not enrolled"})`);
  }
  return lines;
}

/**
 * /factor: show, turn on (`on commands|always|undo|all`) or off (needs the factor:
 * Enclawed's "disable-protection"). Returns the lines to show.
 */
export async function factorCommand(args, { engine, env = process.env, io = {} }) {
  const scopes = loadFactorScopes(env);
  const status = await engine.factorStatus();
  const enrolled = describeFactors(status);
  const [verb, ...rest] = args;
  const pick = (rest.includes("all") ? Object.keys(SCOPES) : rest).filter((x) => Object.hasOwn(SCOPES, x));
  if (verb === "store") {
    const want = rest.join(" ").trim();
    if (!want) {
      return [`enrollment used: ${engine.factorStore ?? "enclawed"} (setting: ${loadFactorStore(env)})`, "/factor store auto | enclawed | enclawed-code | FOLDER (another Enclawed-based system's state folder)"];
    }
    if (!["auto", "enclawed", "enclawed-code"].includes(want) && !path.isAbsolute(want.replace(/^~(?=\/|$)/, ""))) {
      return ["/factor store auto | enclawed | enclawed-code | /absolute/folder"];
    }
    // Pointing the gate elsewhere changes who can pass it: the factor enrolled now, first.
    if (enrolled.length) {
      try {
        await engine.secondFactor("policy-change", `CrowdCode: second-factor enrollment from ${loadFactorStore(env)} to ${want}`, io);
      } catch (err) {
        return [`left as it was: Enclawed's second factor was not given (${err.code ?? "refused"})`];
      }
    }
    saveFactorStore(want, env);
    await engine.record?.("factor.store", { store: want }).catch(() => {});
    return [`enrollment: ${want} (used from the next start of CrowdCode™)`];
  }
  if (!verb) {
    return [
      `Enclawed's second factor: ${enrolled.length ? enrolled.join(", ") : "none enrolled (/factor enroll passkey)"} (enrollment: ${engine.factorStore ?? "enclawed"})`,
      ...Object.entries(SCOPES).map(([k, v]) => `  ${scopes.includes(k) ? "on " : "off"}  ${k.padEnd(9)} ${v.what}`),
      "/factor enroll passkey|key [label] · /factor remove LABEL · /factor on launch|commands|always|undo|all · /factor off … (changes need the factor) · /factor store …",
    ];
  }
  if (verb === "enroll") {
    // Adding a factor: Enclawed asks one already enrolled first, so only its holder can.
    const kind = rest[0] === "key" ? "key" : rest[0] === "passkey" || !rest[0] ? "passkey" : null;
    if (!kind) {
      return ["/factor enroll passkey [label] · /factor enroll key [label]"];
    }
    const lines = [];
    const r = await enrollFactor(kind, { env, label: rest.slice(1).join(" ") || null, yes: io.yes ?? (async () => false), say: (t) => (io.say ? io.say(t) : lines.push(t)), readCode: io.readCode ?? null });
    if (r.ok) {
      await engine.record?.("factor.enroll", { kind }).catch(() => {});
    }
    return [...lines, r.text, ...(r.ok && !scopes.length ? ["/factor on launch|always|undo chooses when it is asked"] : [])];
  }
  if (verb === "remove") {
    const id = rest.join(" ").trim();
    const cred = status.credentials.find((c) => c.id === id || c.label === id);
    if (!cred) {
      return [`no factor "${id}"; enrolled: ${enrolled.join(", ") || "none"}`];
    }
    try {
      const { fw, ctx } = await setupFactorContext({ env, io });
      await fw.removeSecurityKey(ctx, { id: cred.id });
      await engine.record?.("factor.remove", { kind: cred.kind ?? "key" }).catch(() => {});
      return [`removed ${cred.label ?? cred.id}`];
    } catch (err) {
      return [`not removed: ${String(err.message).split("\n")[0]}`];
    }
  }
  if (!pick.length) {
    return [`which? ${Object.keys(SCOPES).join(", ")}, or all; /factor store chooses the enrollment`];
  }
  if (verb === "on") {
    if (!enrolled.length) {
      return ["no second factor is enrolled, so nothing could be approved. Enroll one first: /factor enroll passkey (or /factor enroll key for a FIDO2 security key)"];
    }
    saveFactorScopes([...scopes, ...pick], env);
    await engine.record?.("factor.on", { scopes: pick }).catch(() => {});
    return [`second factor now needed for: ${pick.map((k) => SCOPES[k].what).join("; ")}`];
  }
  if (verb === "off") {
    try {
      await engine.secondFactor("disable-protection", `CrowdCode: stop asking the second factor for ${pick.join(", ")}`, io);
    } catch (err) {
      return [`left on: Enclawed's second factor was not given (${err.code ?? "refused"}): ${String(err.message).split("\n")[0]}`];
    }
    saveFactorScopes(
      scopes.filter((k) => !pick.includes(k)),
      env,
    );
    await engine.record?.("factor.off", { scopes: pick }).catch(() => {});
    return [`second factor no longer needed for: ${pick.map((k) => SCOPES[k].what).join("; ")}`];
  }
  return ["/factor, /factor on …, /factor off …"];
}

// ─── Enrollment (setup, and later by whoever passes the current factor) ─────────────────────
// Enclawed does the ceremony and keeps the credential: a passkey through its one-time loopback
// page in the browser (Windows Hello, Touch ID or iCloud Keychain, Android, a phone by QR code:
// every OS), a FIDO2 security key through libfido2's tools. When a factor is enrolled already,
// Enclawed asks it first: only someone who passes it can add or remove one.

/** Enclawed's second-factor context outside a session (setup), with the enrollment chosen in /factor store. */
export async function setupFactorContext({ env = process.env, io = {}, fw = null } = {}) {
  const f = fw ?? (await import("./enclawed.mjs").then((m) => m.loadFramework()));
  const { factorStoreOf } = await import("./engine.mjs");
  const store = await factorStoreOf(f, env, loadFactorStore(env));
  // Enclawed records every enrollment in its audit log (CrowdCode™'s, as a session does): opened
  // here, since setup runs outside a session; without it Enclawed refuses ("the audit log is not open").
  const { stateDirOf } = await import("./state.mjs");
  const { HOST } = await import("./engine.mjs");
  const dir = stateDirOf(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const audit = typeof f.AuditLogger === "function" ? new f.AuditLogger({ filePath: path.join(dir, "audit.jsonl") }) : null;
  if (audit) {
    try {
      f.setRuntime(Object.freeze({ flavor: "open", policy: f.defaultOpenPolicy(), audit, restoreFetch: () => {}, fipsRequired: false, moduleDecisions: null }));
    } catch {
      // a runtime is set already (inside a session): its audit log is the one used
    }
  }
  return { fw: f, ctx: { env, ...(store.stateDir ? { stateDir: store.stateDir } : {}), ...(store.rpId ? { rpId: store.rpId } : {}), interactive: true, ...(audit ? { audit: async (e) => audit.append({ type: e.type, actor: HOST, level: "info", payload: e.payload }) } : {}), ...io } };
}

/**
 * What a session's engine offers for the second factor (factorStatus, secondFactor, record), outside
 * a session: the desktop app's dialogs and the page's jobs use factorCommand with it, as /factor does.
 */
export async function factorEngine({ env = process.env, io = {}, fw = null } = {}) {
  const { fw: f, ctx } = await setupFactorContext({ env, io, fw });
  return {
    factorStore: loadFactorStore(env),
    factorStatus: () => f.secondFactorStatus(ctx),
    secondFactor: (purpose, detail, more = {}) => f.assertSecondFactor({ ...ctx, ...more }, { purpose, detail, allowTicket: false }),
    record: async (type, payload) => ctx.audit?.({ type, payload }),
  };
}

/** libfido2's tools (for a FIDO2 security key) by package manager. */
const FIDO_PACKAGES = { "apt-get": "fido2-tools", dnf: "fido2-tools", yum: "fido2-tools", zypper: "libfido2-utils", pacman: "libfido2", apk: "libfido2-tools", brew: "libfido2" };

const onPath = (name) => String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).some((d) => fs.existsSync(path.join(d, name)) || fs.existsSync(path.join(d, `${name}.exe`)));

/**
 * libfido2's tools present, or installed with the person's yes (the system's package manager; on
 * macOS Homebrew, no password). True when they are there afterwards.
 */
export async function ensureFidoTools({ yes, say, which = onPath, run = runInherit } = {}) {
  if (which("fido2-token")) {
    return true;
  }
  const pm = ["brew", "apt-get", "dnf", "yum", "zypper", "pacman", "apk"].find((p) => which(p));
  if (!pm || process.platform === "win32") {
    say("A FIDO2 security key needs libfido2's tools, which this computer lacks. On Windows: Yubico's libfido2 release (developers.yubico.com/libfido2/Releases); elsewhere: your package manager's libfido2 tools.");
    return false;
  }
  const pkg = FIDO_PACKAGES[pm];
  const root = typeof process.getuid === "function" && process.getuid() === 0;
  const sudo = pm !== "brew" && !root;
  if (!(await yes(`A FIDO2 security key needs libfido2's tools. Install ${pkg} now with ${pm}${sudo ? " (sudo asks for your password)" : ""}?`, true))) {
    return false;
  }
  const args = { brew: ["install", pkg], "apt-get": ["install", "-y", pkg], dnf: ["install", "-y", pkg], yum: ["install", "-y", pkg], zypper: ["--non-interactive", "install", pkg], pacman: ["-S", "--noconfirm", "--needed", pkg], apk: ["add", pkg] }[pm];
  const code = await run(sudo ? "sudo" : pm, sudo ? [pm, ...args] : args);
  say(code === 0 ? `${pkg} installed` : `${pm} stopped with code ${code}`);
  return which("fido2-token");
}

function runInherit(cmd, args) {
  return new Promise((resolve) => {
    import("node:child_process").then(({ spawn }) => {
      const c = spawn(cmd, args, { stdio: process.stdin.isTTY ? "inherit" : "ignore" });
      c.on("error", () => resolve(127));
      c.on("close", (code) => resolve(code ?? 1));
    });
  });
}

/** Enroll one factor ("passkey" or "key"); { ok, text }. Enclawed asks an enrolled factor first. */
export async function enrollFactor(kind, { env = process.env, label = null, yes, say, readCode = null, fw = null, fido = ensureFidoTools } = {}) {
  if (kind === "key" && !(await fido({ yes, say }))) {
    return { ok: false, text: "no security key enrolled: libfido2's tools are missing" };
  }
  const { fw: f, ctx } = await setupFactorContext({ env, fw, io: { say: (t) => say(String(t)), ...(readCode ? { readCode } : {}) } });
  const name = (label ?? (kind === "passkey" ? os.hostname() : "security key")).slice(0, 60);
  try {
    if (kind === "passkey") {
      say("Enclawed opens a page in your browser: confirm there with Windows Hello, Touch ID, your phone or a security key.");
      await f.enrollPasskey(ctx, { label: name });
    } else {
      say("Touch your security key when it blinks (and type its PIN if it asks).");
      await f.enrollSecurityKey(ctx, { label: name });
    }
    return { ok: true, text: `${kind === "passkey" ? "passkey" : "security key"} "${name}" enrolled` };
  } catch (err) {
    return { ok: false, text: `not enrolled: ${String(err.message).split("\n")[0]}` };
  }
}

/**
 * Setup's second-factor step: what is enrolled; a passkey (recommended) and, optionally, a FIDO2
 * security key; then when CrowdCode™ asks for it. With one enrolled already, adding another goes
 * through it (Enclawed asks), so only someone who passes it changes this.
 */
export async function factorStep({ env = process.env, yes, say, readCode = null, fw = null, enroll = enrollFactor, enclaweder = false } = {}) {
  say("");
  let status = null;
  try {
    const c = await setupFactorContext({ env, fw });
    status = await c.fw.secondFactorStatus(c.ctx);
  } catch {
    status = { credentials: [] };
  }
  const have = describeFactors(status);
  if (enclaweder) {
    // The Enclaweder checks its authenticator code itself (Microsoft Authenticator or another app,
    // set up on the device): that is the second factor, and a FIDO2 key adds nothing to it.
    say("Second factor: the Enclaweder's authenticator code (from Microsoft Authenticator or the app set up on the device). Enclawed asks for it, and the Enclaweder checks it.");
    let added = 0;
    if (await yes("Also a passkey on this computer, as a backup when the Enclaweder is not at hand? Optional", false)) {
      const r = await enroll("passkey", { env, yes, say, readCode, fw });
      say(`  ${r.text}`);
      added += r.ok ? 1 : 0;
    }
    if (!loadFactorScopes(env).length) {
      saveFactorScopes(["launch", "always", "undo"], env);
      say("  CrowdCode™ asks for it when it starts, for \"always\" answers and for /undo; /factor changes that (it asks for the factor).");
    }
    return { enrolled: have.length + added, device: true };
  }
  if (have.length) {
    say(`Second factor (two-step check): ${have.join(", ")}.`);
    if (!(await yes("Add another (a backup passkey or security key)? Enclawed asks for one you have first", false))) {
      return { enrolled: have.length };
    }
  } else {
    say("Second factor (two-step check): CrowdCode™ can ask for a passkey or a security key before it starts and before changes to what Enclawed allows, so nobody else at this computer can use it or loosen it.");
  }
  let added = 0;
  if (await yes("Set up a passkey (Windows Hello, Touch ID, your phone)? Recommended", !have.length)) {
    const r = await enroll("passkey", { env, yes, say, readCode, fw });
    say(`  ${r.text}`);
    added += r.ok ? 1 : 0;
  }
  if (await yes("Also a FIDO2 security key (YubiKey, Titan …)? Optional", false)) {
    const r = await enroll("key", { env, yes, say, readCode, fw });
    say(`  ${r.text}`);
    added += r.ok ? 1 : 0;
  }
  if (added && !have.length) {
    // The first factor: asked when CrowdCode™ starts, for "always" answers and for /undo; /factor changes it (with the factor).
    saveFactorScopes(["launch", "always", "undo"], env);
    say("  CrowdCode™ now asks for it when it starts, for \"always\" answers and for /undo; /factor changes that (it asks for the factor).");
  }
  return { enrolled: have.length + added };
}
