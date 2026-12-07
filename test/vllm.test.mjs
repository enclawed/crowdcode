// vLLM as the preferred server, the pinned base and its LoRA rounds, and
// training candidates (kept locally, dropped when they hold a credential,
// trained on only after approval).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { main } from "../src/cli.mjs";
import { openEngine } from "../src/engine.mjs";
import { DEFAULT_SERVERS, detectServer, newestAdapter } from "../src/model-client.mjs";
import { listCandidates, readCandidate, saveCandidate, setApproval } from "../src/training.mjs";
import { adapterDigest, cachedBaseDigest, computeBaseDigest, fineTunability } from "../src/weights.mjs";
import { makeProject, mockServer, tmpRoot, toolCall } from "./helpers.mjs";

const sink = () => {
  let s = "";
  const w = new Writable({ write(c, _e, cb) { s += c; cb(); } });
  w.text = () => s;
  return w;
};

/** A Hugging Face model directory (tiny stand-in weights). */
function hfDir(root, { license = "apache-2.0", quantized = false } = {}) {
  const dir = path.join(root, "Qwen2.5-Coder-32B-Instruct");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ architectures: ["Qwen2ForCausalLM"], ...(quantized ? { quantization_config: { quant_method: "awq" } } : {}) }));
  fs.writeFileSync(path.join(dir, "model-00001-of-00001.safetensors"), "weights");
  fs.writeFileSync(path.join(dir, "README.md"), `---\nlicense: ${license}\n---\n# model\n`);
  return dir;
}

function vllmFetch(data) {
  return async (url) => {
    if (!String(url).startsWith("http://127.0.0.1:8000/")) {
      throw new Error("connection refused");
    }
    return { ok: true, json: async () => ({ object: "list", data }) };
  };
}

test("vLLM is looked for first", () => {
  assert.equal(DEFAULT_SERVERS[0].kind, "vllm");
  assert.match(DEFAULT_SERVERS[0].baseUrl, /:8000\//);
});

test("vLLM: the newest CrowdCode™ adapter on the served base is chosen; base and adapter recorded", async () => {
  const data = [
    { id: "Qwen2.5-Coder-32B-Instruct", owned_by: "vllm", root: "/models/Qwen2.5-Coder-32B-Instruct", parent: null },
    { id: "crowdcode-lora-r0001", owned_by: "vllm", root: "/state/adapters/crowdcode-lora-r0001", parent: "Qwen2.5-Coder-32B-Instruct" },
    { id: "crowdcode-lora-r0003", owned_by: "vllm", root: "/state/adapters/crowdcode-lora-r0003", parent: "Qwen2.5-Coder-32B-Instruct" },
    { id: "someone-elses-lora", owned_by: "vllm", root: "/x", parent: "Qwen2.5-Coder-32B-Instruct" },
    { id: "crowdcode-lora-r0009", owned_by: "vllm", root: "/y", parent: "a-base-not-served" },
  ];
  const s = await detectServer({ fetchImpl: vllmFetch(data) });
  assert.equal(s.kind, "vllm");
  assert.equal(s.model, "crowdcode-lora-r0003");
  assert.deepEqual(s.base, { id: "Qwen2.5-Coder-32B-Instruct", root: "/models/Qwen2.5-Coder-32B-Instruct" });
  assert.equal(s.adapter.id, "crowdcode-lora-r0003");
  assert.equal(newestAdapter(data.slice(0, 1)), null);
  const named = await detectServer({ model: "Qwen2.5-Coder-32B-Instruct", fetchImpl: vllmFetch(data) });
  assert.equal(named.adapter, null, "naming the base runs it without an adapter");
});

test("fine-tunability: vLLM serving local unquantized safetensors with an open license", () => {
  const root = tmpRoot();
  const dir = hfDir(root);
  const vllm = { kind: "vllm", base: { id: "Qwen2.5-Coder-32B-Instruct", root: dir } };
  assert.deepEqual(fineTunability(vllm), { ok: true, problems: [], license: "apache-2.0" });
  assert.equal(fineTunability({ kind: "ollama", base: { id: "qwen2.5:32b-instruct", root: null } }).ok, false);
  assert.equal(fineTunability({ kind: "vllm", base: { id: "Qwen/Qwen2.5-Coder-32B-Instruct", root: "Qwen/Qwen2.5-Coder-32B-Instruct" } }).ok, false, "a hub id, not a local directory");
  const q = fineTunability({ kind: "vllm", base: { id: "q", root: hfDir(path.join(root, "q"), { quantized: true }) } });
  assert.match(q.problems.join(" "), /quantized/);
  const l = fineTunability({ kind: "vllm", base: { id: "l", root: hfDir(path.join(root, "l"), { license: "other" }) } });
  assert.match(l.problems.join(" "), /license other/);
});

test("base digest is computed on request, cached, and dropped when the weights change", async () => {
  const root = tmpRoot();
  const dir = hfDir(root);
  const stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { mode: 0o700 });
  assert.equal(cachedBaseDigest(stateDir, dir), null);
  const d = await computeBaseDigest(stateDir, dir);
  assert.match(d, /^[0-9a-f]{64}$/);
  assert.equal(cachedBaseDigest(stateDir, dir), d);
  fs.appendFileSync(path.join(dir, "model-00001-of-00001.safetensors"), "changed");
  assert.equal(cachedBaseDigest(stateDir, dir), null);
  const a = path.join(root, "adapter");
  fs.mkdirSync(a);
  fs.writeFileSync(path.join(a, "adapter_config.json"), "{}");
  fs.writeFileSync(path.join(a, "adapter_model.safetensors"), "lora");
  assert.match(await adapterDigest(a), /^[0-9a-f]{64}$/);
});

test("training candidates: kept locally, approved and revoked; a credential drops the record", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const stateDir = path.join(root, "state");
  const engine = await openEngine({ projectDir, stateDir, runId: "t-train" });
  try {
    const result = (runId, content) => ({
      payload: { run_id: runId, created_at: new Date().toISOString(), model: { id: "m" }, engine: {}, outcome: "kept", guardrails: { stop_reason: "done" }, calls: {}, project: { files_changed: ["add.mjs"] } },
      patch: { text: JSON.stringify({ files: [] }) },
      transcript: [{ role: "system", content: "sys" }, { role: "user", content }],
    });
    const ok = saveCandidate({ stateDir, result: result("11111111-aaaa", "fix add"), projectDir, receiptFile: "r.json", findCredentials: engine.findCredentials });
    assert.equal(ok.kept, true);
    const bad = saveCandidate({ stateDir, result: result("22222222-bbbb", `use token ghp_${"a".repeat(36)}`), projectDir, receiptFile: "r.json", findCredentials: engine.findCredentials });
    assert.equal(bad.kept, false);
    const redacted = saveCandidate({ stateDir, result: result("33333333-cccc", "[secret value removed by Enclawed]"), projectDir, receiptFile: "r.json", findCredentials: engine.findCredentials });
    assert.equal(redacted.kept, false, "text the engine already redacted counts as a credential");
    const dropped = readCandidate(stateDir, "22222222-bbbb");
    assert.equal(dropped.status, "dropped");
    assert.equal(dropped.messages, undefined, "dropped, not redacted-and-kept");
    assert.ok(!fs.readFileSync(path.join(stateDir, "training", "22222222-bbbb.json"), "utf8").includes("ghp_"));
    if (process.platform !== "win32") {
      assert.equal((fs.statSync(path.join(stateDir, "training", "11111111-aaaa.json")).mode & 0o777).toString(8), "600"); // Windows: no mode bits
    }
    assert.equal(setApproval(stateDir, "11111111-aaaa", true).status, "approved");
    assert.equal(setApproval(stateDir, "11111111-aaaa", false).status, "candidate");
    assert.throws(() => setApproval(stateDir, "22222222-bbbb", true), /never be used/);
    assert.throws(() => readCandidate(stateDir, "../../keys/x"), /not a run id/);
    assert.equal(listCandidates(stateDir).length, 3);
  } finally {
    await engine.close();
  }
});

test("crowdcode -p keeps the session as a candidate; --no-keep-session does not", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const stateDir = path.join(root, "state");
  const script = [{ content: "", tool_calls: [toolCall("read_file", { path: "add.mjs" })] }, { content: "Read it." }];
  for (const keep of [true, false]) {
    const srv = await mockServer(script);
    try {
      const code = await main(["-p", "look at add", "--base-url", srv.baseUrl, "--project", projectDir, "--test-cmd", "node --test", ...(keep ? [] : ["--no-keep-session"])], { env: { ...process.env, CROWDCODE_STATE_DIR: stateDir }, stdout: sink(), stderr: sink() });
      assert.equal(code, 0);
    } finally {
      await srv.close();
    }
  }
  const out = sink();
  assert.equal(await main(["training", "list"], { env: { ...process.env, CROWDCODE_STATE_DIR: stateDir }, stdout: out, stderr: sink() }), 0);
  const rows = out.text().split("\n").filter((l) => /^\s+[✓✗ ]\s+\d+\s/.test(l));
  assert.equal(rows.length, 1, out.text());
  assert.match(rows[0], /^\s+1\s+.*proj\s+unlabeled\s+look at add\s+kept/, "numbered, not approved yet, not labeled (no model to label with)");
  const id = listCandidates(stateDir)[0].run_id;
  const rec = readCandidate(stateDir, id);
  assert.equal(rec.messages[0].role, "system");
  assert.ok(rec.messages.some((m) => m.role === "tool" && /a - b/.test(m.content)), "the transcript holds the tool results");
});
