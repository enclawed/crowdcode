// `ccode doctor`: problems are found and each comes with what to do; it changes nothing.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { checks } from "../src/doctor.mjs";
import { tmpRoot } from "./helpers.mjs";

const hw = { gpus: [{ name: "RTX 4090", totalGb: 24, usedGb: 0, bandwidth: 1008, fp8: true }], ramGb: 64, accelerator: "cpu", cpu: "x" };

test("doctor: a missing model, a refused host and a missing runtime are problems, each with a fix", async () => {
  const root = tmpRoot();
  const cfg = path.join(root, "cfg");
  fs.mkdirSync(cfg);
  const model = path.join(root, "Qwen2.5-Coder-7B-Instruct");
  fs.mkdirSync(model);
  fs.writeFileSync(path.join(model, "config.json"), JSON.stringify({ num_hidden_layers: 28, num_key_value_heads: 4, num_attention_heads: 28, hidden_size: 3584 }));
  fs.writeFileSync(
    path.join(cfg, "config.json"),
    JSON.stringify({
      servers: [
        { name: "coder", model, engine: "llama.cpp", port: 8199 },
        { name: "media", role: "media", model: path.join(root, "gone"), port: 8198 },
        { name: "far", url: "http://gpu.example.lan:8000/v1" },
      ],
    }),
  );
  fs.writeFileSync(path.join(cfg, "policy.json"), JSON.stringify({ enclawed: { policy: { allowedHosts: ["127.0.0.1"] } } }));
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: cfg, CROWDCODE_STATE_DIR: path.join(root, "state") };
  const before = fs.readdirSync(root).sort();
  const list = await checks({ env, hw, engines: { vllm: null, "llama.cpp": null, ollama: null } });
  const find = (re) => list.find((c) => re.test(c.text));
  assert.equal(find(/llama\.cpp: not installed/).status, "fail", "a configured server needs it");
  assert.match(find(/llama\.cpp: not installed/).fix, /ccode install llama\.cpp/);
  assert.equal(find(/gone is not there/).status, "fail");
  assert.match(find(/gone is not there/).fix, /ccode models use NAME --media/);
  assert.equal(find(/does not allow gpu\.example\.lan/).status, "fail");
  assert.ok(list.every((c) => c.status !== "fail" || c.fix), "every problem says what to do");
  assert.deepEqual(fs.readdirSync(root).sort(), before, "it changes nothing");

  fs.writeFileSync(path.join(cfg, "config.json"), "{ not json");
  const broken = await checks({ env, hw, engines: { vllm: null, "llama.cpp": null, ollama: null } });
  assert.equal(broken.find((c) => /config\.json is not valid/.test(c.text)).status, "fail");
});

test("doctor: the training environment is checked (missing, built for another GPU, or ready)", async () => {
  const root = tmpRoot();
  const cfg = path.join(root, "cfg");
  fs.mkdirSync(cfg);
  const model = path.join(root, "Qwen2.5-Coder-7B-Instruct");
  fs.mkdirSync(model);
  fs.writeFileSync(path.join(model, "config.json"), JSON.stringify({ num_hidden_layers: 28, num_key_value_heads: 4, num_attention_heads: 28, hidden_size: 3584 }));
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ servers: [{ name: "coder", model, engine: "llama.cpp", port: 8199 }] }));
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: cfg, CROWDCODE_STATE_DIR: path.join(root, "state") };
  const engines = { vllm: null, "llama.cpp": "/x/llama-server", ollama: null };
  const runtimesDir = path.join(root, "runtimes");
  const cpuHw = { gpus: [], ramGb: 64, accelerator: "cpu", cpu: "x" };
  const find = (list) => list.find((c) => c.area === "training" && /training environment/.test(c.text));
  const missing = find(await checks({ env, hw: cpuHw, engines, runtimesDir }));
  assert.equal(missing.status, "warn");
  assert.match(missing.fix, /ccode install trainer/);
  const t = path.join(runtimesDir, "trainer");
  fs.mkdirSync(path.join(t, "venv", "bin"), { recursive: true });
  fs.writeFileSync(path.join(t, "venv", "bin", "python"), "");
  fs.writeFileSync(path.join(t, "crowdcode-trainer.json"), JSON.stringify({ kind: "cuda", torch: "2.16.0+cu132", pins: { transformers: "5.27.1" }, check: { gpu: "RTX" } }));
  const other = find(await checks({ env, hw: cpuHw, engines, runtimesDir }));
  assert.equal(other.status, "warn", "built for CUDA, but this computer has no NVIDIA GPU");
  fs.writeFileSync(path.join(t, "crowdcode-trainer.json"), JSON.stringify({ kind: "cpu", torch: "2.16.0+cpu", pins: { transformers: "5.27.1" }, check: {} }));
  const ok = find(await checks({ env, hw: cpuHw, engines, runtimesDir }));
  assert.equal(ok.status, "ok");
  assert.match(ok.text, /PyTorch 2\.16\.0\+cpu/);
});
