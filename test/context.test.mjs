// The context window (context.mjs), project instructions, and the read-only
// navigation tools (list_files, search) decided by Enclawed end to end.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { projectInstructions, runTask } from "../src/agent.mjs";
import { budgetOf, calibrate, estimateTokens, fitContext } from "../src/context.mjs";
import { openEngine } from "../src/engine.mjs";
import { globRe } from "../src/tools.mjs";
import { makeProject, mockServer, silentUi, tmpRoot, toolCall, needsContainment } from "./helpers.mjs";

const big = (n, c = "x") => c.repeat(n);

test("context: a conversation that fits is left alone; old tool output is cut first", async () => {
  const msgs = [{ role: "system", content: "rules" }, { role: "user", content: "hi" }];
  assert.equal(await fitContext(msgs, { maxModelLen: 32768 }), null);
  // Ten big tool results (~17k tokens), budget ~9.6k tokens: the old ones are cut, the last four kept.
  const m2 = [{ role: "system", content: "rules" }, { role: "user", content: "task" }];
  for (let i = 0; i < 10; i++) {
    m2.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] });
    m2.push({ role: "tool", tool_call_id: `c${i}`, content: big(5000, String(i)) });
  }
  const r = await fitContext(m2, { maxModelLen: 12000 });
  assert.ok(r.cut >= 5, JSON.stringify(r));
  assert.equal(r.summarized, 0);
  assert.ok(r.after <= budgetOf(12000));
  assert.equal(m2.at(-1).content.length, 5000, "the latest result is whole");
  assert.match(m2[3].content, /characters cut to save context/);
  assert.equal(m2[0].content, "rules", "the system prompt is never touched");
});

test("context: when cutting is not enough, the model summarizes the older part; tool calls stay with their results", async () => {
  const srv = await mockServer([{ content: "SUMMARY: asked for X; changed a.js; tests pass." }]);
  try {
    const msgs = [{ role: "system", content: "rules" }];
    for (let i = 0; i < 40; i++) {
      msgs.push({ role: "user", content: `request ${i} ${big(900)}` });
      msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "run_tests", arguments: "{}" } }] });
      msgs.push({ role: "tool", tool_call_id: `c${i}`, content: `ok ${i}` });
      msgs.push({ role: "assistant", content: `done ${i} ${big(900)}` });
    }
    const r = await fitContext(msgs, { maxModelLen: 8192, baseUrl: srv.baseUrl, model: "mock-coder" });
    assert.ok(r.summarized > 50, JSON.stringify(r));
    assert.match(msgs[1].content, /was summarized[\s\S]*SUMMARY: asked for X/);
    assert.ok(r.after <= budgetOf(8192));
    for (let i = 1; i < msgs.length; i++) {
      if (msgs[i].role === "tool") {
        assert.ok(msgs[i - 1].tool_calls?.some((c) => c.id === msgs[i].tool_call_id), "every tool result follows its call");
      }
    }
    assert.equal(msgs.at(-1).content.startsWith("done 39"), true, "the latest turn is kept");
    assert.match(srv.requests[0].messages[0].content, /Summarize this earlier part/);
  } finally {
    await srv.close();
  }
  // No model to summarize with: the older part is dropped, with a note saying so.
  const m3 = [{ role: "system", content: "rules" }];
  for (let i = 0; i < 30; i++) {
    m3.push({ role: "user", content: big(2000) }, { role: "assistant", content: big(2000) });
  }
  const r3 = await fitContext(m3, { maxModelLen: 8192 });
  assert.ok(r3.dropped > 0);
  assert.match(m3[1].content, /was removed to fit/);
});

test("context: estimates calibrate on the server's own counts; a single huge message is cut to fit", async () => {
  const session = {};
  const msgs = [{ role: "user", content: big(40_000) }];
  calibrate(session, msgs, 10_000);
  assert.ok(session.charsPerToken > 3.5 && session.charsPerToken < 4.5);
  assert.ok(Math.abs(estimateTokens(msgs, session.charsPerToken) - 10_000) < 200);
  const one = [{ role: "system", content: "rules" }, { role: "user", content: "read this" }, { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "read_file", arguments: "{}" } }] }, { role: "tool", tool_call_id: "a", content: big(200_000) }];
  const r = await fitContext(one, { maxModelLen: 8192 });
  assert.ok(r.after <= budgetOf(8192), JSON.stringify(r));
});

test("instructions: CROWDCODE.md (or AGENTS.md) and the person's own file reach the system prompt", () => {
  const root = tmpRoot();
  const proj = path.join(root, "p");
  const cfg = path.join(root, "cfg");
  fs.mkdirSync(proj);
  fs.mkdirSync(cfg);
  assert.equal(projectInstructions(proj, { CROWDCODE_CONFIG_DIR: cfg }), "");
  fs.writeFileSync(path.join(proj, "AGENTS.md"), "Use tabs.");
  assert.match(projectInstructions(proj, { CROWDCODE_CONFIG_DIR: cfg }), /source="AGENTS.md" scope="this project's">\nUse tabs\./);
  fs.writeFileSync(path.join(proj, "CROWDCODE.md"), "Use spaces.");
  fs.writeFileSync(path.join(cfg, "CROWDCODE.md"), "Answer in French.");
  const t = projectInstructions(proj, { CROWDCODE_CONFIG_DIR: cfg });
  assert.match(t, /Answer in French[\s\S]*Use spaces/, "personal first, then the project's CROWDCODE.md (preferred over AGENTS.md)");
  assert.doesNotMatch(t, /Use tabs/);
});

test("tools: list_files and search find code, decided by Enclawed like any read", async () => {
  assert.ok(globRe("src/**/*.mjs").test("src/a/b.mjs") && !globRe("*.md").test("docs/a.md"));
  const root = tmpRoot();
  const projectDir = makeProject(root);
  fs.mkdirSync(path.join(projectDir, "lib", "deep"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "lib", "deep", "util.mjs"), "export function median(xs) {\n  return xs[0];\n}\n");
  fs.mkdirSync(path.join(projectDir, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "node_modules", "x", "median.js"), "median");
  const engine = await openEngine({ projectDir, stateDir: path.join(root, "state"), runId: `t-${Date.now()}`, approve: null });
  const srv = await mockServer([
    { content: "", tool_calls: [toolCall("list_files", { glob: "**/*.mjs" })] },
    { content: "", tool_calls: [toolCall("search", { pattern: "function med", ignore_case: true })] },
    { content: "Found it." },
  ]);
  try {
    const server = { baseUrl: srv.baseUrl, model: "mock-coder", kind: "openai-compatible", maxModelLen: 32768 };
    const r = await runTask({ task: "where is median?", engine, server, ui: silentUi(), session: { messages: [] }, opts: { testCmd: "node --test", stream: false } });
    assert.equal(r.outcome, "kept-unverified");
    const tools = srv.requests[2].messages.filter((m) => m.role === "tool").map((m) => m.content);
    assert.match(tools[0], /lib\/deep\/util\.mjs/);
    assert.doesNotMatch(tools[0], /node_modules/);
    assert.match(tools[1], /^lib\/deep\/util\.mjs:1: export function median/m);
    assert.equal(r.payload.calls.refused, 0);
    assert.match(srv.requests[0].messages[0].content, /list_files, search/);
  } finally {
    await srv.close();
    await engine.close();
  }
});

test("tools: a contained run is reported to Enclawed as it ran (no input-changed-after-decision)", needsContainment, async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root); // a git project: Enclawed runs its tests contained
  const engine = await openEngine({ projectDir: fs.realpathSync(projectDir), stateDir: path.join(root, "state"), runId: `t-${Date.now()}`, approve: null });
  const srv = await mockServer([{ content: "", tool_calls: [toolCall("run_tests", {})] }, { content: "Ran them." }]);
  try {
    const server = { baseUrl: srv.baseUrl, model: "mock-coder", kind: "openai-compatible", maxModelLen: 32768 };
    const session = { messages: [] };
    const r = await runTask({ task: "run the tests", engine, server, ui: silentUi(), session, opts: { testCmd: "node --test", stream: false } });
    assert.equal(r.payload.calls.refused, 0);
    const notes = session.messages.filter((m) => m.role === "system" && /Enclawed/.test(m.content)).map((m) => m.content);
    assert.deepEqual(notes.filter((n) => /input-changed-after-decision/.test(n)), [], notes.join("\n"));
  } finally {
    await srv.close();
    await engine.close();
  }
});

test("agent: a model that only describes the change is told once to make it; a pure answer still ends", async () => {
  const { describesWork } = await import("../src/agent.mjs");
  assert.ok(describesWork("Here is a step-by-step plan to implement it:\n\n1. Lowercase the text\n2. Count"));
  assert.ok(describesWork("Use this:\n```js\nconst x = 1;\n```"));
  assert.ok(!describesWork("The median of [3, 1, 2] is 2."));
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const engine = await openEngine({ projectDir: fs.realpathSync(projectDir), stateDir: path.join(root, "state"), runId: `t-${Date.now()}`, approve: null });
  const fixed = "export const add = (a, b) => a + b;\n";
  const srv = await mockServer([
    { content: "Here is the plan to fix it:\n\n1. Change the minus to a plus\n2. Run the tests" },
    { content: "", tool_calls: [toolCall("write_file", { path: "add.mjs", content: fixed })] },
    { content: "Fixed." },
    // A question: the answer has code, the nudge comes once, the model answers again and it ends.
    { content: "Like this:\n```js\nadd(2, 3)\n```" },
    { content: "Like this: add(2, 3). No change is needed." },
  ]);
  try {
    const server = { baseUrl: srv.baseUrl, model: "mock-coder", kind: "openai-compatible", maxModelLen: 32768 };
    const r = await runTask({ task: "fix add", engine, server, ui: silentUi(), session: { messages: [] }, opts: { testCmd: "node --test", stream: false } });
    assert.equal(fs.readFileSync(path.join(projectDir, "add.mjs"), "utf8"), fixed, "nudged once, it made the change");
    assert.equal(r.stopReason, "done");
    const q = await runTask({ task: "how do I call add?", engine, server, ui: silentUi(), session: { messages: [] }, opts: { testCmd: "node --test", stream: false } });
    assert.equal(q.stopReason, "done");
    assert.equal(srv.requests.length, 5, "one nudge per task, never a loop");
  } finally {
    await srv.close();
    await engine.close();
  }
});

test("tools: writing a file's current content says nothing changed", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const same = fs.readFileSync(path.join(projectDir, "add.mjs"), "utf8");
  const engine = await openEngine({ projectDir: fs.realpathSync(projectDir), stateDir: path.join(root, "state"), runId: `t-${Date.now()}`, approve: null });
  const srv = await mockServer([{ content: "", tool_calls: [toolCall("write_file", { path: "add.mjs", content: same })] }, { content: "Done." }]);
  try {
    const server = { baseUrl: srv.baseUrl, model: "mock-coder", kind: "openai-compatible", maxModelLen: 32768 };
    await runTask({ task: "rewrite add.mjs as it is", engine, server, ui: silentUi(), session: { messages: [] }, opts: { testCmd: "node --test", stream: false } });
    const result = srv.requests[1].messages.find((m) => m.role === "tool").content;
    assert.match(result, /^no change: add\.mjs already holds exactly this content/);
  } finally {
    await srv.close();
    await engine.close();
  }
});
