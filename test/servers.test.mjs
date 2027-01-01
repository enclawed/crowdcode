// Model servers CrowdCode™ runs: started when it starts, stopped when it closes
// (never one it did not start, never one another session still uses), a
// malformed config refused, and Enclawed's policy as the gate for every host.
// A tiny stand-in for vLLM answers like it (models and chat).

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => setTimeout(() => {
    const j = JSON.parse(b || "{}");
    if (j.stream) { res.setHeader("content-type", "text/event-stream"); res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: "Hello from " + name + "." } }] }) + '\\n\\n'); res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + '\\n\\n'); res.end('data: [DONE]\\n\\n'); }
    else res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "Hello from " + name + "." }, finish_reason: "stop" }] }));
  }, Number(process.env.FAKE_CHAT_DELAY) || 0));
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

/** A fake `vllm` that is still loading: it never answers (stands for "warming up"). */
function slowVllm(root) {
  const f = path.join(root, "slow-vllm");
  fs.writeFileSync(f, `#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  return f;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("servers: Ctrl+C while the model is still warming up stops the server CrowdCode™ started (it does not stay in memory)", { ...posixScripts, timeout: 120_000 }, async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const port = await freePort();
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: modelDir(root), vllm: slowVllm(root), port }] }));
  const c = spawn(process.execPath, [BIN, "-p", "say hello", "--project", projectDir, "--no-keep-session"], { env: { ...process.env, ...env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((r) => c.on("exit", (code, sig) => r({ code, sig })));
  const recFile = path.join(env.CROWDCODE_STATE_DIR, "servers", "coder.json");
  let rec = null;
  for (let i = 0; i < 300 && !rec; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      rec = JSON.parse(fs.readFileSync(recFile, "utf8"));
    } catch {
      rec = null;
    }
  }
  assert.ok(rec?.pid, "the server was started and recorded");
  assert.ok(alive(rec.pid), "it is warming up");
  c.kill("SIGINT");
  const end = await exited;
  assert.notEqual(end.code, 0);
  for (let i = 0; i < 50 && alive(rec.pid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const left = alive(rec.pid);
  if (left) {
    process.kill(-rec.pid, "SIGKILL");
  }
  assert.equal(left, false, "no model server left after Ctrl+C during the warm-up");
});

test("servers: a server CrowdCode™ started for an earlier setup (another model or port) is stopped by the next session, not left in memory", { timeout: 120_000 }, async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const [oldPort, newPort] = [await freePort(), await freePort()];
  const write = (port, name) => fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: modelDir(root, name), vllm: fakeVllm(root), port }] }));
  write(oldPort, "Old-Coder");
  const first = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session", "--keep-servers"], env);
  assert.equal(first.code, 0, first.out);
  assert.equal(await answers(oldPort), true, "the earlier setup's server was left running");
  // setup changes the coding model (and its port), as `ccode setup` does
  write(newPort, "New-Coder");
  const second = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], env);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /stopping coder from the earlier setup \(Old-Coder on port \d+\)/);
  assert.match(second.out, /Hello from New-Coder\./);
  assert.equal(await answers(oldPort), false, "the earlier setup's server is gone");
  assert.equal(await answers(newPort), false, "and the new one stopped when the session closed");
});

/** A fake `vllm` that writes "start <name> <pid> <ms>" and "listen <name> <ms>" to FAKE_LOG, listening after `delayMs`. */
function loggingVllm(root, delayMs = 0) {
  const f = path.join(root, `logging-vllm-${delayMs}`);
  const inner = fakeVllm(root);
  fs.writeFileSync(
    f,
    `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const name = a[a.indexOf("--served-model-name") + 1];
fs.appendFileSync(process.env.FAKE_LOG, "start " + name + " " + process.pid + " " + Date.now() + "\\n");
setTimeout(() => {
  fs.appendFileSync(process.env.FAKE_LOG, "listen " + name + " " + Date.now() + "\\n");
  process.argv = [process.argv[0], ${JSON.stringify(inner)}, ...a];
  require(${JSON.stringify(inner)});
}, ${delayMs});
`,
    { mode: 0o755 },
  );
  return f;
}
const logLines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" ")) : []);

test("servers: a model server CrowdCode™ did not start, on its port, is never used: CrowdCode™ stops with what runs there and how to stop it, and leaves it running", posixScripts, async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const port = await freePort();
  const dir = modelDir(root);
  const theirs = spawn(fakeVllm(root), ["serve", dir, "--served-model-name", "Tiny-Coder", "--port", String(port)], { stdio: "ignore" });
  try {
    for (let i = 0; i < 50 && !(await answers(port)); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: dir, vllm: fakeVllm(root), port }] }));
    const r = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], env);
    assert.notEqual(r.code, 0, "it does not go on with a server it did not start");
    assert.match(r.out, new RegExp(`port ${port} is taken by a model server CrowdCode™ did not start`));
    assert.doesNotMatch(r.out, /Hello from Tiny-Coder/, "the foreign server was not asked anything");
    if (process.platform === "linux" && spawnSync("ss", ["-V"]).status === 0) {
      assert.match(r.out, new RegExp(`process ${theirs.pid}\\b`), "it names the process");
      assert.match(r.out, new RegExp(`kill ${theirs.pid}\\b`), "and how to stop it");
    }
    assert.equal(await answers(port), true, "someone else's server is never stopped by CrowdCode™");
  } finally {
    theirs.kill();
  }
});

test("servers: a session's model servers start one at a time (the next only once the one before answers), and all are stopped when it closes", posixScripts, async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const log = path.join(root, "servers.log");
  const [p1, p2] = [await freePort(), await freePort()];
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ servers: [{ name: "media", role: "media", model: modelDir(root, "Tiny-Media"), vllm: loggingVllm(root, 1500), port: p2 }, { name: "coder", model: modelDir(root, "Tiny-Coder"), vllm: loggingVllm(root, 1500), port: p1 }] }),
  );
  // The coding model answers slowly, so the session is still open when the media model's turn comes.
  const r = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], { ...env, FAKE_LOG: log, FAKE_CHAT_DELAY: "5000" });
  assert.equal(r.code, 0, r.out);
  const lines = logLines(log);
  const at = (kind, name) => Number(lines.find((l) => l[0] === kind && l[1] === name)?.at(-1));
  assert.ok(at("start", "Tiny-Coder") && at("start", "Tiny-Media"), JSON.stringify(lines));
  assert.ok(at("start", "Tiny-Coder") < at("start", "Tiny-Media"), "the coding model first");
  assert.ok(at("start", "Tiny-Media") >= at("listen", "Tiny-Coder"), "the media model starts only once the coding model answers, never both loading at once");
  assert.equal(lines.filter((l) => l[0] === "start").length, 2, "each started once");
  assert.equal(await answers(p1), false, "the coding model's server is gone after CrowdCode™ closed");
  assert.equal(await answers(p2), false, "and the media model's");
});

test("servers: a session that closes before its next server's turn leaves no server behind (none starts after the close)", posixScripts, async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const log = path.join(root, "servers.log");
  const [p1, p2] = [await freePort(), await freePort()];
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ servers: [{ name: "coder", model: modelDir(root, "Tiny-Coder"), vllm: loggingVllm(root), port: p1 }, { name: "media", role: "media", model: modelDir(root, "Tiny-Media"), vllm: loggingVllm(root, 500), port: p2 }] }),
  );
  const r = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], { ...env, FAKE_LOG: log });
  assert.equal(r.code, 0, r.out);
  await new Promise((res) => setTimeout(res, 3000));
  const alive = logLines(log).filter((l) => l[0] === "start").map((l) => Number(l[2])).filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  for (const pid of alive) {
    process.kill(pid, "SIGKILL");
  }
  assert.deepEqual(alive, [], "no model server left running after the session closed");
  assert.equal(await answers(p2), false);
});

test("servers: a model server CrowdCode™ already runs is used, never started a second time", posixScripts, async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const log = path.join(root, "servers.log");
  const port = await freePort();
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: modelDir(root), vllm: loggingVllm(root), port }] }));
  const first = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session", "--keep-servers"], { ...env, FAKE_LOG: log });
  assert.equal(first.code, 0, first.out);
  const second = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], { ...env, FAKE_LOG: log });
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /Hello from Tiny-Coder\./);
  assert.equal(logLines(log).filter((l) => l[0] === "start").length, 1, "started once, by the first session; the second used it");
  assert.equal(await answers(port), false, "and stopped when the session using it closed");
});

test("servers: one model per GPU across sessions: another session's model server for another model is stopped before this one starts; the same model is shared, not loaded twice", posixScripts, async () => {
  const { root, projectDir, configDir, env } = setupDirs();
  const log = path.join(root, "servers.log");
  const [pa, pb] = [await freePort(), await freePort()];
  const writeConfig = (servers) => fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ servers }));
  const modelA = modelDir(root, "Model-A");
  writeConfig([{ name: "coder", model: modelA, vllm: loggingVllm(root), port: pa }]);
  const a = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session", "--keep-servers"], { ...env, FAKE_LOG: log });
  assert.equal(a.code, 0, a.out);
  // Session A is still open and uses it (its session record, owned by a live process: this test).
  const sessionA = path.join(env.CROWDCODE_STATE_DIR, "sessions", "session-a");
  fs.mkdirSync(sessionA, { recursive: true });
  fs.writeFileSync(path.join(sessionA, "owner.json"), JSON.stringify({ pid: process.pid, host: (await import("node:os")).hostname(), started: new Date().toISOString() }));
  fs.writeFileSync(path.join(sessionA, "servers.json"), JSON.stringify(["coder"]));
  try {
    // Session B, another setup with the same model under another name: shared, not loaded twice.
    writeConfig([{ name: "helper", model: modelA, vllm: loggingVllm(root), port: pb }]);
    const shared = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], { ...env, FAKE_LOG: log });
    assert.equal(shared.code, 0, shared.out);
    assert.match(shared.out, /Hello from Model-A\./);
    assert.equal(logLines(log).filter((l) => l[0] === "start").length, 1, "the same model is not loaded a second time");
    assert.equal(await answers(pa), true, "session A's server still runs (session A uses it)");
    // Session C wants another model: session A's is stopped first, then C's starts.
    writeConfig([{ name: "other", model: modelDir(root, "Model-B"), vllm: loggingVllm(root), port: pb }]);
    const c = await run(["-p", "say hello", "--project", projectDir, "--no-keep-session"], { ...env, FAKE_LOG: log });
    assert.equal(c.code, 0, c.out);
    assert.match(c.out, /stopping coder \(Model-A\), which another CrowdCode™ session started: one model per GPU/);
    assert.match(c.out, /Hello from Model-B\./);
    assert.equal(await answers(pa), false, "session A's model was stopped");
    assert.equal(await answers(pb), false, "and C's stopped when C closed");
  } finally {
    fs.rmSync(sessionA, { recursive: true, force: true });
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
