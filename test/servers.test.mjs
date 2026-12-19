// Model servers CrowdCode™ runs: started when it starts, stopped when it closes
// (never one it did not start, never one another session still uses), a
// malformed config refused, and Enclawed's policy as the gate for every host.
// A tiny stand-in for vLLM answers like it (models and chat).

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadServers } from "../src/servers.mjs";
import { allowHosts, normalizeUrl, runSetup } from "../src/setup.mjs";
import { makeProject, tmpRoot, posixScripts } from "./helpers.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "crowdcode.mjs");

/** A fake `vllm` program: `vllm serve DIR --served-model-name N --port P ...` answers models and chat. */
function fakeVllm(root) {
  const f = path.join(root, "fake-vllm");
  fs.writeFileSync(
    f,
    `#!/usr/bin/env node
const http = require("node:http");
const a = process.argv.slice(2);
const at = (k) => a[a.indexOf(k) + 1];
const name = at("--served-model-name"), port = Number(at("--port"));
http.createServer((req, res) => {
  if (req.url === "/v1/models") { res.end(JSON.stringify({ object: "list", data: [{ id: name, object: "model", owned_by: "vllm", max_model_len: 32768 }] })); return; }
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const j = JSON.parse(b || "{}");
    if (j.stream) { res.setHeader("content-type", "text/event-stream"); res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: "Hello from " + name + "." } }] }) + '\\n\\n'); res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + '\\n\\n'); res.end('data: [DONE]\\n\\n'); }
    else res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "Hello from " + name + "." }, finish_reason: "stop" }] }));
  });
}).listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return f;
}

function modelDir(root, name = "Tiny-Coder") {
  const d = path.join(root, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "config.json"), JSON.stringify({ architectures: ["Qwen2ForCausalLM"] }));
  return d;
}

const freePort = () =>
  new Promise((res) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

const answers = async (port) => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(1000) })).ok;
  } catch {
    return false;
  }
};

function run(args, env) {
  const c = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  c.out = "";
  c.stdout.on("data", (b) => (c.out += b));
  c.stderr.on("data", (b) => (c.out += b));
  return new Promise((r) => c.on("exit", (code) => r({ code, out: c.out })));
}

function setupDirs() {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const configDir = path.join(root, "config");
  fs.mkdirSync(configDir);
  return { root, projectDir, configDir, env: { CROWDCODE_STATE_DIR: path.join(root, "state"), CROWDCODE_CONFIG_DIR: configDir } };
}

test("servers: CrowdCode™ starts the configured vLLM when it starts and stops it when it closes", async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const port = await freePort();
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: modelDir(root), vllm: fakeVllm(root), port }] }));
  const r = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], env);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /is up \(/, "no line between the start and the logo, only an empty one");
  assert.match(r.out, /Hello from Tiny-Coder\./);
  assert.match(r.out, /stopped coder/);
  assert.equal(await answers(port), false, "the server is gone after CrowdCode™ closed");
  assert.deepEqual(fs.readdirSync(path.join(env.CROWDCODE_STATE_DIR, "servers")).filter((f) => f.endsWith(".json")), [], "no record left");
});

test("servers: a server that was already running is used and never stopped", posixScripts, async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const port = await freePort();
  const dir = modelDir(root);
  const mine = spawn(fakeVllm(root), ["serve", dir, "--served-model-name", "Tiny-Coder", "--port", String(port)], { stdio: "ignore" });
  try {
    for (let i = 0; i < 50 && !(await answers(port)); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: dir, vllm: fakeVllm(root), port }] }));
    const r = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], env);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /stopped coder/);
    assert.equal(await answers(port), true, "someone else's server keeps running");
  } finally {
    mine.kill();
  }
});

test("servers: --keep-servers leaves it running; `servers stop` stops it", async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const port = await freePort();
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: modelDir(root), vllm: fakeVllm(root), port }] }));
  const r = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session", "--keep-servers"], env);
  assert.equal(r.code, 0, r.out);
  assert.equal(await answers(port), true);
  const status = await run(["servers"], env);
  assert.match(status.out, /● coder\s+coder\s+Tiny-Coder\s+this machine :\d+\s+answering, started by CrowdCode™/);
  const stop = await run(["servers", "stop"], env);
  assert.match(stop.out, /stopped coder/);
  assert.equal(await answers(port), false);
});

test("servers: Enclawed's policy is the gate for every host CrowdCode™ reaches", async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const port = await freePort();
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: modelDir(root), vllm: fakeVllm(root), port }] }));
  // A policy that lists hosts but not this machine: even the local server is out of reach.
  allowHosts(configDir, ["gpu.example.org"]);
  let r = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], env);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /Enclawed's policy does not let CrowdCode™ reach 127\.0\.0\.1/);
  assert.equal(await answers(port), false, "and what it started is stopped again");
  // A remote server whose host the policy does not list is refused before anything starts.
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", url: "http://other.example.net:8000/v1" }] }));
  r = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], env);
  assert.match(r.out, /does not allow the host other\.example\.net/);
});

test("servers: the config is checked; setup writes it from plain answers", async () => {
  const { configDir, env } = setupDirs();
  const bad = (servers, re) => {
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers }));
    assert.throws(() => loadServers({ CROWDCODE_CONFIG_DIR: configDir }), re);
  };
  bad([{ name: "Bad Name", model: "/m" }], /"name"/);
  bad([{ name: "coder" }], /"model"/);
  bad([{ name: "coder", model: "/m", port: 80 }], /"port"/);
  bad([{ name: "coder", model: "/m", ssh: "-oProxyCommand=x" }], /"ssh"/);
  bad([{ name: "coder", url: "ftp://x" }], /http or https/);
  assert.equal(normalizeUrl("gpu-box.lan:8000"), "http://gpu-box.lan:8000/v1");
  assert.equal(normalizeUrl("https://models.example.org/v1/"), "https://models.example.org/v1");
  fs.rmSync(path.join(configDir, "config.json"));
  const out = { text: "", write(t) { this.text += t; } };
  assert.equal(await runSetup({ env: { ...process.env, ...env }, stdout: out, answers: ["n", "3", "gpu-box.lan:8000", "n", "y", "y", "n"] }), 0);
  const cfg = loadServers({ CROWDCODE_CONFIG_DIR: configDir });
  assert.deepEqual(cfg.map((s) => [s.name, s.kind, s.baseUrl]), [["coder", "url", "http://gpu-box.lan:8000/v1"]]);
  const pol = JSON.parse(fs.readFileSync(path.join(configDir, "policy.json"), "utf8"));
  assert.deepEqual(pol.enclawed.policy.allowedHosts, ["127.0.0.1", "::1", "localhost", "gpu-box.lan"]);
  assert.match(out.text, /Enclawed decides which computers CrowdCode™ may connect to/);
});

test("setup: on this computer, the models that fit are listed and the one picked is configured for its runtime", async () => {
  const root = tmpRoot();
  const configDir = path.join(root, "cfg");
  const model = modelDir(root, "Qwen2.5-Coder-7B-Instruct");
  fs.writeFileSync(path.join(model, "model.safetensors"), Buffer.alloc(1000));
  const out = { text: "", write(t) { this.text += t; } };
  const hardware = { gpus: [{ name: "RTX 4090", totalGb: 24, usedGb: 0, bandwidth: 1008, fp8: true }], ramGb: 64, accelerator: "nvidia", cpu: "x" };
  const runtimes = { vllm: "/opt/vllm/bin/vllm", "llama.cpp": null, ollama: null };
  // No pasted media (asked first); this computer; the model folder; no host list.
  assert.equal(await runSetup({ env: { ...process.env, CROWDCODE_CONFIG_DIR: configDir, HOME: root }, stdout: out, answers: ["n", "1", model, "n"], hardware, runtimes }), 0, out.text);
  assert.match(out.text, /This computer: RTX 4090 \(24 GB\)/);
  assert.match(out.text, /score +model +params +runs best on/);
  assert.match(out.text, /Qwen2\.5-Coder-7B-Instruct.*vLLM/);
  const [c] = loadServers({ CROWDCODE_CONFIG_DIR: configDir });
  assert.equal(c.model, model);
  assert.equal(c.engine, "vllm");
  assert.equal(c.bin, path.resolve("/opt/vllm/bin/vllm"));
  assert.equal(c.env.TOOL_PARSER, "hermes");
  assert.match(c.env.MAX_MODEL_LEN, /^\d+$/);
});

test("setup: the question about pasted media comes before any model is listed; a coding model that reads images needs a second model only for the rest", async () => {
  const root = tmpRoot();
  const configDir = path.join(root, "cfg");
  const out = { text: "", write(t) { this.text += t; } };
  const hardware = { gpus: [{ name: "RTX 4090", totalGb: 24, usedGb: 0, bandwidth: 1008, fp8: true }], ramGb: 64, accelerator: "nvidia", cpu: "x" };
  const runtimes = { vllm: "/opt/vllm/bin/vllm", "llama.cpp": null, ollama: null };
  // Pasted media wanted; the coding model on a server at an address (its abilities unknown), then
  // the second model is offered at once (no second yes/no), here declined: "No such model for now".
  await runSetup({ env: { ...process.env, CROWDCODE_CONFIG_DIR: configDir, HOME: root }, stdout: out, answers: ["y", "3", "gpu-box.lan:8000", "n", "y", "4", "y", "n"], hardware, runtimes });
  const asked = out.text.indexOf("understand screenshots, photos, voice notes and videos");
  assert.ok(asked >= 0, out.text);
  assert.ok(asked < out.text.indexOf("Where should the coding model run?"), "asked before the coding model is chosen");
  assert.match(out.text, /A second model reads what you paste/);
  assert.ok(out.text.indexOf("Where should the image, audio and video model run?") > out.text.indexOf("Where should the coding model run?"));
  assert.doesNotMatch(out.text, /Add a model that understands/, "never asked again after the coding model");
});

test("servers: tests leave no stand-in vLLM behind", () => {
  let left = "";
  try {
    left = execFileSync("pgrep", ["-f", "fake-vllm serve"], { encoding: "utf8" });
  } catch {
    left = "";
  }
  assert.equal(left.trim(), "");
});

test("setup: no NVIDIA GPU found, it asks for nvidia-smi instead of assuming there is none; a working path is kept and the GPU used", { skip: process.platform === "win32" || process.platform === "darwin" }, async () => {
  const root = tmpRoot();
  const configDir = path.join(root, "cfg");
  const smi = path.join(root, "bin", "nvidia-smi");
  fs.mkdirSync(path.dirname(smi), { recursive: true });
  fs.writeFileSync(smi, "#!/bin/sh\necho 'NVIDIA RTX Test'\n", { mode: 0o755 });
  const cpu = { gpus: [], ramGb: 32, accelerator: "cpu", cpu: "x" };
  const gpu = { gpus: [{ name: "NVIDIA RTX Test", totalGb: 24, usedGb: 0, bandwidth: 1008, fp8: true }], ramGb: 32, accelerator: "nvidia", cpu: "x" };
  let calls = 0;
  const detect = async () => (calls++ === 0 ? cpu : gpu);
  const out = { text: "", write(t) { this.text += t; } };
  const runtimes = { vllm: "/opt/vllm/bin/vllm", "llama.cpp": null, ollama: null };
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: configDir, HOME: root };
  // No pasted media; this computer; a wrong path, then the right one; then no model (an id that does not exist ends the test).
  await runSetup({ env, stdout: out, answers: ["n", "1", path.join(root, "nope"), smi], detect, runtimes }).catch(() => {});
  assert.match(out.text, /No NVIDIA GPU was found\. If this computer has one, type the path to nvidia-smi/);
  assert.match(out.text, /there is no .*nope\. Try again/);
  assert.match(out.text, /Found: NVIDIA RTX Test\. CrowdCode™ uses this nvidia-smi from now on/);
  assert.match(out.text, /This computer: .*NVIDIA RTX Test|This computer: .*RTX Test/);
  assert.equal(fs.readFileSync(path.join(configDir, "nvidia-smi.path"), "utf8").trim(), smi);
});

test("setup: no image/audio/video model fits this computer: it says so and offers a way out, instead of asking for a model forever", async () => {
  const root = tmpRoot();
  const out = { text: "", write(t) { this.text += t; } };
  const hardware = { gpus: [{ name: "Tiny GPU", totalGb: 2, usedGb: 0, bandwidth: 100 }], ramGb: 3, freeRamGb: 2, accelerator: "nvidia", platform: "linux", cpu: "x" };
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: path.join(root, "cfg"), HOME: root };
  fs.mkdirSync(env.CROWDCODE_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.CROWDCODE_CONFIG_DIR, "config.json"), JSON.stringify({ modelsDir: path.join(root, "models") }));
  // Pasted media: yes; the coding model: "nowhere special"; the media model: on this computer -> none fits -> no such model.
  const done = runSetup({ env, stdout: out, answers: ["y", "4", "1", "2"], hardware, runtimes: { vllm: null, "llama.cpp": null, ollama: null } }).then(() => "finished", (e) => `stopped: ${e.message}`);
  const r = await Promise.race([done, new Promise((res) => setTimeout(() => res("hung"), 20_000))]);
  assert.notEqual(r, "hung", out.text.slice(-800));
  assert.match(out.text, /No image, audio and video model runs well on this computer \(2 GB of GPU memory\)/);
  assert.match(out.text, /What now\?/);
  assert.doesNotMatch(out.text, /Which model\? \[1\]/, "no list to choose from, so no question about it");
});
