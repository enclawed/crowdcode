// The user guide: every chapter loads, questions find the right section, the
// Markdown renders, and `ccode guide` answers (from the excerpts themselves
// when no model is running).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ABOUT_CROWDCODE, aboutCrowdCode, guideMessages, loadGuide, retrieve } from "../src/guide.mjs";
import { toHtml } from "../scripts/build-guide.mjs";
import { tmpRoot } from "./helpers.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "crowdcode.mjs");

test("guide: questions find the section that answers them", () => {
  const s = loadGuide();
  assert.ok(s.length > 30, "the guide is chunked into many sections");
  const top = (q) => retrieve(q, s, 1)[0]?.heading;
  assert.equal(top("how do I run the model on another computer?"), "Where can the model run?");
  assert.equal(top("how do I uninstall it"), "Uninstall");
  assert.equal(top("paste a screenshot"), "Three ways to attach");
  assert.equal(top("add my own jokes"), "The startup jokes");
  assert.equal(top("what does Enclawed refuse"), "Enclawed decides every action");
  assert.deepEqual(retrieve("zzz qqq", s), []);
  const g = guideMessages("how do I undo the last change");
  assert.match(g.messages[0].content, /from the excerpts of its user guide/);
  assert.match(g.messages[1].content, /Question: how do I undo the last change$/);
  assert.ok(ABOUT_CROWDCODE.test("how do I set up ccode on my laptop?") && !ABOUT_CROWDCODE.test("fix the median bug"));
});

test("guide: every page says CrowdCode™ (paths and commands in code keep their real names)", () => {
  for (const s of loadGuide()) {
    // The credit the license asks for is quoted word for word ("CrowdCode is copyright ..."),
    // and long sections are split into parts, so a part of the license can stand outside its fence.
    const prose = `${s.page} ${s.heading} ${s.text}`.replace(/```[\s\S]*?```|`[^`]*`/g, "").replace(/CrowdCode is copyright 2026 Enclawed, Inc\./g, "");
    assert.doesNotMatch(prose, /CrowdCode(?!™)/, `${s.file}: ${s.heading}`);
  }
});

test("guide: Markdown to HTML (headings, lists, tables, code, links)", () => {
  const html = toHtml("# Title\n\nSome **bold** and `code` and [a link](02-setup.md).\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | <2> |\n\n```\nx < y\n```\n");
  assert.match(html, /<h1 id="title">Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong> and <code>code<\/code> and <a href="02-setup.html">a link<\/a>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<td>&lt;2&gt;<\/td>/);
  assert.match(html, /<pre><code>x &lt; y<\/code><\/pre>/);
});

test("guide: `ccode guide` answers from the guide itself when no model runs", () => {
  const root = tmpRoot();
  const r = spawnSync(process.execPath, [BIN, "guide", "how do I uninstall it", "--base-url", "http://127.0.0.1:9/v1"], { env: { ...process.env, CROWDCODE_STATE_DIR: path.join(root, "s"), CROWDCODE_CONFIG_DIR: path.join(root, "c") }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no model server is running, so here are the matching parts of the guide/);
  assert.match(r.stdout, /install\.sh uninstall/);
  assert.match(r.stdout, /from the guide: Installing CrowdCode™ › Uninstall/);
});

test("guide: the reference carries CrowdCode™'s license word for word, and the credit", () => {
  const ref = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "guide", "09-reference.md"), "utf8");
  const license = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "LICENSE"), "utf8").trimEnd();
  assert.ok(ref.includes(`\`\`\`\n${license}\n\`\`\``), "the license in the guide is the LICENSE file, unchanged");
  assert.ok(ref.includes("Created with CrowdCode™. CrowdCode is copyright 2026 Enclawed, Inc., released under MIT license."));
});

test("a question about Enclawed, Inc. the company is not a question about CrowdCode", () => {
  assert.ok(!aboutCrowdCode("can you browse the web and verify everything about Enclawed, Inc. and Vitatech.net?"));
  assert.ok(!aboutCrowdCode("what does enclawed do as a business?"));
  assert.ok(aboutCrowdCode("how does enclawed decide a command?"));
  assert.ok(aboutCrowdCode("which company makes crowdcode, and how do I set it up?"));
});
