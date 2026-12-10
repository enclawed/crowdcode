// "?command": the person's own shell command goes through Enclawed and its audit log.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.mjs";
import { personCommandOf, personShell, personShellNote } from "../src/person-shell.mjs";
import { makeProject, silentUi, tmpRoot } from "./helpers.mjs";

test("person shell: ? starts a command; anything else is not one", () => {
  assert.equal(personCommandOf("?ls -la"), "ls -la");
  assert.equal(personCommandOf("  ? git status "), "git status");
  assert.equal(personCommandOf("?"), "");
  assert.equal(personCommandOf("what is this?"), null);
  assert.equal(personCommandOf("/help"), null);
});

const auditOf = (stateDir) =>
  fs
    .readFileSync(path.join(stateDir, "audit.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

test("person shell: decided by Enclawed, run as decided, and in Enclawed's audit log; a refusal too", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const stateDir = path.join(root, "state");
  const asked = [];
  const engine = await openEngine({ projectDir, stateDir, runId: `p-${Date.now()}`, approve: async (req) => (asked.push(req), "") });
  try {
    const ui = silentUi();
    const r = await personShell("git status --short", { engine, ui, testCmd: "true" });
    assert.equal(r.ran, true, JSON.stringify(ui.events));
    assert.equal(r.exitCode, 0);
    assert.ok(ui.events.some(([k]) => k === "allowed"), "Enclawed allowed it");
    assert.match(personShellNote("git status --short", r), /The person ran this shell command themselves/);
    const recs = auditOf(stateDir).filter((e) => JSON.stringify(e).includes("crowdcode.person.shell"));
    assert.equal(recs.length, 1, "the command is in Enclawed's audit log");
    const flat = recs.map((e) => JSON.stringify(e));
    assert.ok(flat.some((x) => /"ran":true/.test(x) && /git status --short/.test(x)));
  } finally {
    await engine.close();
  }
});

test("person shell: what Enclawed does not allow does not run, and is recorded", async () => {
  const records = [];
  let ran = false;
  const engine = {
    projectDir: tmpRoot(),
    actor: { sessionId: "s", subagentId: null },
    approvalRoute: "person",
    personTurn() {},
    decide: async () => ({ outcome: "ask", answer: "deny", codes: ["shell:x"], answerReason: "Enclawed: not approved" }),
    post: async () => ((ran = true), {}),
    record: async (type, payload) => records.push([type, payload]),
  };
  const r = await personShell("make deploy", { engine, ui: silentUi(), testCmd: "true" });
  assert.equal(r.ran, false);
  assert.equal(ran, false);
  assert.match(personShellNote("make deploy", r), /Enclawed did not run it/);
  assert.equal(records[0][0], "person.shell");
  assert.equal(records[0][1].ran, false);
  assert.deepEqual(records[0][1].codes, ["shell:x"]);
});
