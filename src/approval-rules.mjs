// "Always" answers to Enclawed's questions (DESIGN.md 8.4).
//
// Enclawed decides everything about them, through its adapter kit's
// approvalRules (the same code Enclawed Code uses):
//   - what an asked call can be remembered as, if at all (rememberOfAskedCall:
//     a command's exact words where it runs, one part of a compound line, a
//     file write; never a line with variables that change what code loads);
//   - whether that may be remembered at all (rememberable: never anything
//     that names Enclawed's or CrowdCode™'s protected state);
//   - whether a saved rule answers a later call (ruleAnswers, rememberedHit).
// CrowdCode™ only keeps the person's rules in a file (0600) and, when Enclawed
// says rules of theirs answer a question, gives the answer they gave before.
// Every such answer, and every rule saved, goes into Enclawed's audit log.
// Rules apply only where a person could have been asked (an interactive
// session); with no person (-p), what asks is denied as before.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "./lifecycle.mjs";

export const rulesFile = (stateDir) => path.join(stateDir, "approval-rules.json");

/** The saved rules ([{ id, match, scope, project, text, created_at }]); a malformed file or rule counts as none. */
export function readRules(file, kit = null) {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) {
    return [];
  }
  return list.filter((r) => r && typeof r.id === "string" && (r.scope === "project" || r.scope === "all") && (!kit || kit.approvalRules.validMatch(r.match)));
}

function writeRules(file, rules) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(rules, null, 2)}\n`, 0o600);
}

/** Save the rules a remembered match is stored as (one per part of a compound line); returns them. */
export function addRules(file, kit, match, project) {
  const rules = readRules(file, kit);
  const added = [];
  for (const m of kit.approvalParts.rulesToSave(match)) {
    const same = rules.find((r) => r.scope === "project" && r.project === project && kit.approvalParts.canonicalMatch(r.match) === kit.approvalParts.canonicalMatch(m));
    if (same) {
      added.push(same);
      continue;
    }
    const r = { id: randomUUID().slice(0, 8), match: m, scope: "project", project, text: kit.approvalRules.describeMatch(m), created_at: new Date().toISOString() };
    rules.push(r);
    added.push(r);
  }
  writeRules(file, rules);
  return added;
}

/** Forget rules by id (or every rule, for "all"; or this project's, given `project`); returns how many. */
export function forgetRules(file, which, { project = null } = {}) {
  const rules = readRules(file);
  const keep = rules.filter((r) => !(which === "all" ? !project || r.project === project : r.id === which));
  writeRules(file, keep);
  return rules.length - keep.length;
}

/**
 * The call as Enclawed's rule matcher knows calls (its CallIdentity, in the
 * tool names it uses): a shell line as Bash, a whole-file write as Write, an
 * edit as Edit, with the real path. null for anything else (never remembered).
 */
export function callIdentity(event, projectDir) {
  const cwd = event.cwd ?? projectDir;
  if (event.kind === "shell" && typeof event.command?.text === "string") {
    return { tool: "Bash", input: { command: event.command.text }, cwd };
  }
  if (event.kind === "fs-write" && event.writes?.length === 1 && typeof event.writes[0].path === "string" && event.writes[0].path) {
    const p = path.resolve(cwd, event.writes[0].path);
    return { tool: event.writes[0].op === "edit" ? "Edit" : "Write", input: { file_path: p }, cwd };
  }
  return null;
}

/**
 * `ccode approvals [forget ID|all]` and `/approvals`: the rules, newest last,
 * of one project (or every project with none given), or forget some.
 */
export function approvalsText(stateDir, args, { project = null } = {}) {
  const file = rulesFile(stateDir);
  if (args[0] === "forget") {
    const which = args[1];
    if (!which) {
      return "usage: approvals forget ID|all";
    }
    const n = forgetRules(file, which, { project });
    return n ? `forgot ${n} "always" answer(s); Enclawed asks about them again` : `no "always" answer ${which}`;
  }
  const list = readRules(file).filter((r) => !project || r.project === project);
  if (!list.length) {
    return `no "always" answers${project ? " for this project" : ""}. When Enclawed asks, add "always" after the code to allow that command from now on.`;
  }
  return [
    `"always" answers${project ? " for this project" : ""} (forget one: approvals forget ID):`,
    ...list.map((r) => `  ${r.id}  ${r.text}${project ? "" : `  [${r.project}]`}  (${r.created_at.slice(0, 10)})`),
  ].join("\n");
}
