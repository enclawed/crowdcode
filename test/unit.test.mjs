import assert from "node:assert/strict";
import test from "node:test";
import { StepChain, checkChain } from "../src/chain.mjs";
import { canonicalize } from "../src/jcs.mjs";
import { parseArgs } from "../src/args.mjs";
import { pickModel } from "../src/model-client.mjs";
import { signReceipt, verifyReceipt, RECEIPT_SCHEMA } from "../src/receipt.mjs";
import { loadOrCreateKey } from "../src/state.mjs";
import { parseTextToolCalls } from "../src/tool-parse.mjs";
import { createUi } from "../src/ui.mjs";
import { TOOL_NAMES } from "../src/tools.mjs";
import { tmpRoot } from "./helpers.mjs";
import fs from "node:fs";
import path from "node:path";

test("JCS: sorted keys, ECMAScript numbers and strings", () => {
  assert.equal(canonicalize({ b: [1, 2.5, 1e21, -0], a: "é\n", c: null, d: true }), '{"a":"é\\n","b":[1,2.5,1e+21,0],"c":null,"d":true}');
  assert.equal(canonicalize({ "€": 1, "\r": 2, 1: 3 }), '{"\\r":2,"1":3,"€":1}');
  assert.throws(() => canonicalize({ x: Number.NaN }));
});

test("step chain detects reordering and edits", () => {
  const c = new StepChain();
  c.append({ type: "task", x: "1" });
  c.append({ type: "tool", x: "2" });
  assert.equal(checkChain(c.steps, c.head), null);
  const edited = structuredClone(c.steps);
  edited[1].x = "3";
  assert.match(checkChain(edited, c.head), /hash/);
  assert.match(checkChain([c.steps[1], c.steps[0]], c.head), /index/);
});

test("receipt: signs the canonical payload, refuses tampering, key file is 0600", () => {
  const root = tmpRoot();
  const key = loadOrCreateKey(root);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(root, "keys", "run-receipt-ed25519.pem")).mode & 0o777, 0o600); // Windows: no mode bits
  }
  const c = new StepChain();
  c.append({ type: "task" });
  const payload = { schema: RECEIPT_SCHEMA, outcome: "kept", steps: { count: 1, head: c.head, chain: c.steps } };
  const r = signReceipt(payload, key);
  assert.equal(r.signature.attestation, "self-attested-software-key");
  assert.deepEqual(verifyReceipt(r).ok, true);
  const bad = structuredClone(r);
  bad.payload.outcome = "rolled-back";
  assert.equal(verifyReceipt(bad).ok, false);
  assert.equal(loadOrCreateKey(root).keyId, key.keyId, "the key is kept");
});

test("fallback parsing of text tool calls", () => {
  const a = parseTextToolCalls('Let me look.\n<tool_call>{"name": "read_file", "arguments": {"path": "a.js"}}</tool_call>');
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].name, "read_file");
  assert.equal(a.text, "Let me look.");
  const b = parseTextToolCalls('{"name": "run_tests", "parameters": {}}');
  assert.equal(b.calls[0].name, "run_tests");
  const c = parseTextToolCalls("The fix is done: add now returns a + b.");
  assert.equal(c.calls.length, 0);
  const d = parseTextToolCalls('{"answer": 42}');
  assert.equal(d.calls.length, 0, "a JSON reply that is not a call is text");
});

test("fallback parsing: calls embedded in prose name a known tool (Qwen2.5-Coder on vLLM)", () => {
  const known = new Set(["run_tests", "apply_patch"]);
  const a = parseTextToolCalls('Let\'s start by running the tests.\n\n{"name": "run_tests", "arguments": {}}', known);
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].name, "run_tests");
  assert.equal(a.text, "Let's start by running the tests.");
  const b = parseTextToolCalls('Fix:\n```json\n{"name": "apply_patch", "arguments": {"path": "s.mjs", "old_string": "sort()", "new_string": "sort((a, b) => a - b) /* {x} */"}}\n```', known);
  assert.equal(b.calls.length, 1);
  assert.equal(JSON.parse(b.calls[0].arguments).new_string, "sort((a, b) => a - b) /* {x} */", "braces inside strings do not end the object");
  assert.equal(b.text, "Fix:");
  const c = parseTextToolCalls('Use a config like {"name": "my-app", "version": "1.0"} in package.json.', known);
  assert.equal(c.calls.length, 0, "JSON in prose that names no tool is text");
  assert.equal(parseTextToolCalls('Then {"name": "run_tests", "arguments": {}}').calls.length, 0, "without known tools, prose JSON is not parsed");
});

test("args and model choice", () => {
  const o = parseArgs(["-p", "fix it", "--verify-cmd", "npm test", "--max-iterations", "5"]);
  assert.equal(o.print, "fix it");
  assert.equal(o.verifyCmd, "npm test");
  assert.equal(o.maxIterations, 5);
  assert.throws(() => parseArgs(["--max-seconds", "0"]));
  assert.equal(pickModel(["llama3.2:1b", "nomic-embed-text", "qwen2.5:32b-instruct", "llama3.1:8b"]), "qwen2.5:32b-instruct");
});

test("header: Enclawed CrowdCode™, the logo on wide color terminals, one plain line otherwise", async () => {
  const { ASCII_LOGO, LOGO_WIDTH, PRODUCT, header } = await import("../src/brand.mjs");
  assert.equal(PRODUCT, "Enclawed CrowdCode™");
  const rows = ASCII_LOGO.split("\n");
  assert.equal(rows.length, 10);
  assert.ok(rows.every((l) => [...l].length <= 23), "the mark is 23 columns");
  assert.ok(rows.some((l) => l.includes("</>")) && rows.some((l) => l.includes("●  ●  ●")), "the lock holds the crowd and </>");
  assert.equal(header({ version: "1.2.3", detail: ["d"] }), "Enclawed CrowdCode™ 1.2.3\nd");
  assert.equal(header({ version: "1.2.3", color: true, columns: LOGO_WIDTH - 1 }), "Enclawed CrowdCode™ 1.2.3");
  const wide = header({ version: "1.2.3", detail: ["m", "e", "p", "x", "y", "z", "v", "u", "t", "w"], color: true, columns: 100 });
  const plain = wide.replace(/\u001b\[[0-9;]*m/g, "").split("\n");
  assert.equal(plain[3].slice(26), "Enclawed CrowdCode™ 1.2.3", "the product line sits beside the mark");
  assert.equal(plain[4].slice(26), "m");
  assert.equal(plain.at(-1).trim(), "w", "lines past the mark continue in the text column");
});

test("streamed replies: text tool calls are not echoed; the rest of the prose is", () => {
  const show = (tokens) => {
    let out = "";
    const ui = createUi({ out: { write: (s) => { out += s; } }, color: false });
    const sink = ui.streamFilter();
    for (const t of tokens) {
      sink(t);
    }
    ui.endStream(parseTextToolCalls(tokens.join(""), TOOL_NAMES).text);
    return out;
  };
  const call = '{"name": "run_tests", "arguments": {}}';
  assert.equal(show(["Let's run ", "the tests. ", call.slice(0, 12), call.slice(12)]), "\n● Let's run the tests.\n");
  assert.equal(show(["Checking.", "\n<tool", '_call>{"name": "read_file", "arguments": {"path": "a"}}</tool_call>']), "\n● Checking.\n");
  assert.equal(show([call]), "", "a reply that is only a call prints nothing");
  assert.equal(show(["a < b and ", "x`y` hold"]), "\n● a < b and x`y` hold\n", "a lone < or backtick is prose");
  assert.equal(show(["Use ", '{"a": 1}', " as input."]), '\n● Use {"a": 1} as input.\n', "JSON that is not a call is shown at the end");
  assert.equal(show(["Done.", " Summary: ", call, " and more."]), "\n● Done. Summary: and more.\n");
});

test("finish check: only added lines count, and a task asking for logging is left alone", async () => {
  const { FileBefore, leftoverDebug } = await import("../src/finish-check.mjs");
  const fsm = await import("node:fs");
  const pathm = await import("node:path");
  const dir = tmpRoot();
  const f = pathm.join(dir, "a.py");
  fsm.writeFileSync(f, "print('usage')\nx = 1\n");
  const b = new FileBefore(dir);
  b.note([{ realPath: f }, { path: "new.js" }]);
  fsm.writeFileSync(f, "print('usage')\nx = 1\nprint('x is', x)\nbreakpoint()\n");
  fsm.writeFileSync(pathm.join(dir, "new.js"), "debugger;\nconst y = 2;\n");
  const found = leftoverDebug(b.added(), "fix x");
  assert.deepEqual(found.map((x) => `${x.file}:${x.line}`), ["a.py:3", "a.py:4", "new.js:1"]);
  assert.deepEqual(leftoverDebug(b.added(), "add debug logging to x"), []);
});

test("startup quip in a speech bubble, and the box-art prompt", async () => {
  const { QUIPS, allQuips, pickQuip, promptArt, quipBubble } = await import("../src/brand.mjs");
  const own = allQuips({ env: { CROWDCODE_QUIPS_FILE: "/q.txt" }, readFile: () => "# mine\n\nMy own line.\r\nAnother one.\n" });
  const builtIn = allQuips({ env: {}, readFile: () => { throw new Error("none"); } });
  assert.deepEqual(own.slice(builtIn.length), ["My own line.", "Another one."], "the person's own quips join the built-in ones");
  assert.ok(builtIn.length >= 300 && new Set(builtIn).size === builtIn.length, `hundreds of quips, no repeats (${builtIn.length})`);
  assert.ok(QUIPS.length >= 30 && new Set(QUIPS).size === QUIPS.length, "many quips, no repeats");
  assert.equal(pickQuip(() => 0), QUIPS[0]);
  assert.equal(pickQuip(() => 0.999999, QUIPS), QUIPS.at(-1));
  const b = quipBubble("Weights pinned. Adapters stacked. Kettle on.", { columns: 36 }).split("\n");
  assert.deepEqual(b, [
    "  ╭──────────────────────────╮",
    "  │ Weights pinned. Adapters │",
    "  │ stacked. Kettle on.      │",
    "  ╰─┬────────────────────────╯",
    "    ╰── ● ● ● the crowd",
  ]);
  for (const q of builtIn) {
    const lines = quipBubble(q, { columns: 80 }).split("\n");
    assert.ok(lines.every((l) => [...l].length <= 80), `fits 80 columns: ${q}`);
    assert.equal(new Set(lines.slice(0, -1).map((l) => [...l].length)).size, 1, "a closed box");
  }
  const p = promptArt({ project: "proj", model: "Qwen2.5-Coder-32B-Instruct", columns: 100 });
  assert.equal(p.top, "╭─● ● ●─[ CrowdCode™ ]─[ proj ]─[ Qwen2.5-Coder-32B-Instruct ]");
  assert.equal(p.input, "╰─❯ ");
  const narrow = promptArt({ project: "a-very-long-project-directory-name", model: "a-very-long-model-name-from-somewhere", columns: 60 });
  assert.ok([...narrow.top].length <= 60, narrow.top);
  const colored = promptArt({ project: "p", model: "m", color: true });
  assert.match(colored.top, /\u001b\[38;2;143;179;224m● ● ●/, "the crowd in the crowd's color");
});

test("diffs: minimal line edits, hunks with context, a cut for long changes", async () => {
  const { diffLines, diffRows } = await import("../src/diff.mjs");
  const ops = diffLines(["a", "b", "c"], ["a", "x", "c", "d"]).map((e) => `${e.op}${e.line}`);
  assert.deepEqual(ops, [" a", "-b", "+x", " c", "+d"]);
  assert.deepEqual(diffLines([], []), []);
  const many = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const changed = many.map((l, i) => (i === 10 || i === 90 ? `${l}!` : l));
  const r = diffRows(`${many.join("\n")}\n`, `${changed.join("\n")}\n`, { context: 1 });
  assert.equal(r.added, 2);
  assert.equal(r.removed, 2);
  assert.deepEqual(r.rows.map((x) => x.kind), [" ", "-", "+", " ", "hunk", " ", "-", "+", " "], "two hunks, one context line each side");
  assert.equal(r.rows[1].a, 11);
  const big = diffRows("", Array.from({ length: 500 }, (_, i) => `n${i}`).join("\n"), { maxRows: 40 });
  assert.equal(big.rows.length, 41);
  assert.match(big.rows.at(-1).text, /460 more line/);
  assert.deepEqual(diffRows("same\n", "same\n").rows, []);
});
