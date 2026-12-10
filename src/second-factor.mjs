// Enclawed's second factor for what the person chose to protect. By default
// nothing asks for it: the person's own commands, "always" answers and /undo
// run as Enclawed decides. With /factor on, each needs the factor first, checked
// by Enclawed's own gate (a FIDO2 security key, the computer's passkey, or the
// code an Enclaweder verifies) and audited by it. Turning protection off needs
// the factor too; turning it on needs one enrolled (enclawed auth enroll).
// The choice is kept in <config>/second-factor.json.

import fs from "node:fs";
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
      `Enclawed's second factor: ${enrolled.length ? enrolled.join(", ") : "none enrolled (enclawed auth enroll)"} (enrollment: ${engine.factorStore ?? "enclawed"})`,
      ...Object.entries(SCOPES).map(([k, v]) => `  ${scopes.includes(k) ? "on " : "off"}  ${k.padEnd(9)} ${v.what}`),
      "/factor on launch|commands|always|undo|all · /factor off … (needs the factor) · /factor store …",
    ];
  }
  if (!pick.length) {
    return [`which? ${Object.keys(SCOPES).join(", ")}, or all; /factor store chooses the enrollment`];
  }
  if (verb === "on") {
    if (!enrolled.length) {
      return ["no second factor is enrolled, so nothing could be approved. Enroll one first:", ...String((await import("enclawed/framework")).ENROLL_INSTRUCTIONS).split("\n")];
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
