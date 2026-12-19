// Enclawed's question answered with one key, the report of a question that
// should not have been asked, and the input line that stays during a task.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createUi } from "../src/ui.mjs";
import { mailtoOf, reportOf, reportQuestion, REPORT_TO, saveReport } from "../src/report.mjs";
import { rowsOf, visibleLength } from "../src/live-prompt.mjs";
import { tmpRoot } from "./helpers.mjs";

const REQ = { tool: "shell_exec", code: "gitabc", confirm: "To approve, type git abc (the program's name, then the code) and Enter; anything else denies", reason: "Enclawed: it runs code Enclawed can't check", effect: { summary: "runs git tag -d v1" }, codes: ["shell:x"], remember: 'Bash with exactly these words: "git" "tag"' };

function ui(answer, { report = null } = {}) {
  let text = "";
  const asked = [];
  const u = createUi({ out: { write: (s) => (text += s), isTTY: false }, color: false, ask: async (p, opts) => (asked.push(opts), answer), report });
  return { u, text: () => text, asked };
}

test("prompt keys: Enter approves with Enclawed's own code; d denies; a remembers; the question wants a fresh answer", async () => {
  const enter = ui("");
  assert.equal(await enter.u.approve(REQ), "gitabc");
  assert.match(enter.text(), /\[Enter\] approve +\[d\] deny +\[a\] always approve in this project +\[r\] approve and report a bug to Enclawed/);
  assert.deepEqual(enter.asked[0], { fresh: true }, "lines typed before the question are not its answer");
  assert.equal(await ui("d").u.approve(REQ), "");
  assert.deepEqual(await ui("a").u.approve(REQ), { typed: "gitabc", always: true });
  assert.equal(await ui("something else").u.approve(REQ), "something else", "anything else goes to Enclawed, which refuses it");
  assert.deepEqual(await ui("git abc always").u.approve(REQ), { typed: "git abc", always: true }, "Enclawed's word and code still work");
  assert.equal(await ui(null).u.approve(REQ), null);
});

test("prompt keys: a where Enclawed does not let it be remembered approves once and says so", async () => {
  const once = ui("a");
  const req = { ...REQ, remember: null, rememberNot: "approvals of this kind of tool are not remembered" };
  assert.equal(await once.u.approve(req), "gitabc");
  assert.doesNotMatch(once.text(), /a always approve/);
  assert.match(once.text(), /always is not possible here: approvals of this kind/);
  assert.match(once.text(), /approved this once/);
});

test("prompt keys: r approves and reports", async () => {
  const seen = [];
  const r = ui("r", { report: async (req) => (seen.push(req), "report saved") });
  assert.equal(await r.u.approve(REQ), "gitabc");
  assert.equal(seen[0], REQ);
  assert.match(r.text(), /report saved/);
});

test("report: saved privately, a mail draft to Enclawed with what was asked, never file contents", async () => {
  const stateDir = path.join(tmpRoot(), "state");
  const rep = reportOf(REQ, { crowdcode: "1.0.0", enclawed: "2.0.16", platform: "linux", now: new Date("2026-12-03T00:00:00Z") });
  assert.equal(rep.summary, "runs git tag -d v1");
  const file = saveReport(stateDir, rep);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).enclawed, "2.0.16");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o077, 0);
  }
  const url = mailtoOf(rep, file);
  assert.ok(url.startsWith(`mailto:${REPORT_TO}?subject=`));
  assert.ok(url.length < 2000, "fits what Windows passes to a mail program");
  assert.match(decodeURIComponent(url), /runs git tag -d v1/);
  const opened = [];
  assert.match(await reportQuestion(REQ, { stateDir, crowdcode: "1.0.0", enclawed: "2.0.16", open: async (u) => (opened.push(u), true) }), /draft to security@enclawed\.com: check it and press Send/);
  assert.match(await reportQuestion(REQ, { stateDir, crowdcode: "1.0.0", enclawed: "2.0.16", open: async () => false }), /please send it to security@enclawed\.com/);
  assert.equal(opened.length, 1);
});

test("live prompt: sizes on screen ignore colors and count wrapped rows", () => {
  assert.equal(visibleLength("\u001b[1m●\u001b[0m text"), 6);
  assert.equal(visibleLength("50%\r100%"), 4, "after a carriage return, what follows");
  assert.equal(rowsOf(0, 80), 1);
  assert.equal(rowsOf(80, 80), 1);
  assert.equal(rowsOf(81, 80), 2);
});
