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
  commands: { purpose: "admin", what: "your own ?commands" },
  always: { purpose: "policy-change", what: '"always" answers and /approvals forget' },
  undo: { purpose: "history-restore", what: "/undo" },
});

const file = (env) => path.join(configDirOf(env), "second-factor.json");

/** The protected scopes (a list of SCOPES keys; empty by default). */
export function loadFactorScopes(env = process.env) {
  try {
    const j = JSON.parse(fs.readFileSync(file(env), "utf8"));
    return (Array.isArray(j.require) ? j.require : []).filter((x) => Object.hasOwn(SCOPES, x));
  } catch {
    return [];
  }
}

export function saveFactorScopes(scopes, env = process.env) {
  const f = file(env);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${JSON.stringify({ require: [...new Set(scopes)].filter((x) => Object.hasOwn(SCOPES, x)) }, null, 2)}\n`, { mode: 0o600 });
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
  if (!verb) {
    return [
      `Enclawed's second factor: ${enrolled.length ? enrolled.join(", ") : "none enrolled (enclawed auth enroll)"}`,
      ...Object.entries(SCOPES).map(([k, v]) => `  ${scopes.includes(k) ? "on " : "off"}  ${k.padEnd(9)} ${v.what}`),
      "/factor on commands|always|undo|all · /factor off … (needs the factor)",
    ];
  }
  if (!pick.length) {
    return [`which? ${Object.keys(SCOPES).join(", ")} or all`];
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
