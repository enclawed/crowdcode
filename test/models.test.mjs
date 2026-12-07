// Models and runtimes: the scored catalog, the config `ccode models use` writes
// for vLLM, llama.cpp and Ollama, Hugging Face downloads (redirects decided hop
// by hop, resume, checksums), GGUF lookup, and llama.cpp and Ollama run by
// CrowdCode™ (stand-in programs): started and stopped with it, Ollama's model
// pulled when missing, and someone else's Ollama left running with only the
// model CrowdCode™ loaded unloaded.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { archFromConfig, catalogEntry, CATALOG, kvBytesPerToken, parserFor, scoreModel, tokensPerSecond, vllmArgsFor } from "../src/catalog.mjs";
import { fetchHops, hfDownload, hfFindGguf, networkError } from "../src/hf.mjs";
import { localModel, useModel } from "../src/models-command.mjs";
import { launchLock, launchOf, loadServers, modelToAsk, pullRetryable, servedName, startServers } from "../src/servers.mjs";
import { tmpRoot, posixScripts } from "./helpers.mjs";

const GPU = (gb, name = "RTX 4090", bw = 1008, fp8 = true) => ({ gpus: [{ name, totalGb: gb, usedGb: 0, bandwidth: bw, fp8 }], ramGb: 64, accelerator: "nvidia" });
const ALL = { vllm: "/x/vllm", "llama.cpp": "/x/llama-server", ollama: "/x/ollama" };

test("catalog: every entry is complete; the score follows the hardware and picks the runtime", () => {
  for (const m of CATALOG) {
    assert.match(m.id, /^[\w.-]+\/[\w.-]+$/, m.id);
    assert.ok(m.params > 0 && m.ctx >= 8192 && m.license && m.role, m.id);
    assert.ok(kvBytesPerToken(m) > 1000, m.id);
  }
  const q7 = catalogEntry("Qwen/Qwen2.5-Coder-7B-Instruct");
  const q32 = catalogEntry("Qwen2.5-Coder-32B-Instruct");
  // A big GPU: vLLM at full or FP8 precision; a 24 GB one: smaller precision or less context.
  const big = scoreModel(q32, GPU(96, "RTX PRO 6000 Blackwell", 1792), { engines: ALL });
  assert.equal(big.engine, "vllm");
  assert.ok(big.score >= 85 && big.trainable, JSON.stringify(big));
  const mid = scoreModel(q32, GPU(24), { engines: ALL });
  assert.ok(mid.score < big.score && mid.score > 0);
  assert.equal(scoreModel(q7, GPU(24), { engines: ALL }).engine, "vllm");
  // A Mac: never vLLM; a CPU: a 4-bit GGUF, slowly; too big: won't run.
  const mac = scoreModel(q7, { gpus: [{ name: "Apple M3 Max", totalGb: 48, usedGb: 0, bandwidth: 400, fp8: false }], ramGb: 64, accelerator: "apple", unified: true }, { engines: ALL });
  assert.notEqual(mac.engine, "vllm");
  const cpu = scoreModel(q7, { gpus: [], ramGb: 32, accelerator: "cpu" }, { engines: ALL });
  assert.equal(cpu.where, "cpu");
  assert.ok(cpu.score > 0 && cpu.score < 50);
  assert.equal(scoreModel(catalogEntry("Qwen/Qwen3-Coder-480B-A35B-Instruct"), { gpus: [], ramGb: 32, accelerator: "cpu" }).score, 0);
  // A runtime that is not installed loses a near-tie; asked for one runtime, only it is scored.
  assert.equal(scoreModel(q7, GPU(24), { engines: { vllm: null, "llama.cpp": "/x", ollama: null } }).engine, "llama.cpp");
  assert.equal(scoreModel(q7, GPU(24), { engines: ALL, only: "ollama" }).engine, "ollama");
  assert.ok(tokensPerSecond(1000, 1) < 1000 * 0.65, "a per-token overhead keeps tiny models realistic");
});

test("models use: the config written for vLLM, llama.cpp and Ollama, each runnable as written", () => {
  const root = tmpRoot();
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: path.join(root, "cfg") };
  const q7 = catalogEntry("Qwen/Qwen2.5-Coder-7B-Instruct");
  const dir = path.join(root, "Qwen2.5-Coder-7B-Instruct");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "config.json"), "{}");
  const s = scoreModel(q7, GPU(24), { engines: ALL, only: "vllm" });
  useModel(dir, { env, score: s, entry: q7, engine: "vllm", hw: GPU(24) });
  let c = loadServers(env)[0];
  assert.equal(c.engine, "vllm");
  assert.equal(c.env.TOOL_PARSER, "hermes");
  assert.match(c.env.KV_CACHE, /^\d+G$/);
  assert.equal(c.port, 8000);
  assert.deepEqual(launchOf(c, "serve.sh").args, ["serve.sh", dir]);

  const gguf = path.join(root, "qwen2.5-coder-7b-instruct-q4_k_m.gguf");
  fs.writeFileSync(gguf, "GGUF");
  useModel(gguf, { env, score: scoreModel(q7, GPU(24), { only: "llama.cpp" }), entry: q7, engine: "llama.cpp" });
  c = loadServers(env)[0];
  assert.equal(c.engine, "llama.cpp");
  assert.equal(c.port, 8080);
  assert.equal(servedName(c), "qwen2.5-coder-7b-instruct-q4_k_m");
  const l = launchOf(c);
  assert.equal(l.cmd, "llama-server");
  assert.deepEqual(l.args.slice(0, 2), ["-m", gguf]);
  assert.ok(l.args.includes("--jinja") && l.args.includes(String(c.ctx)), "tool calls from the chat template; the context that fits");
  assert.equal(localModel(gguf).source, "gguf");

  useModel("qwen2.5-coder:7b", { env, score: scoreModel(q7, GPU(24), { only: "ollama" }), entry: q7, engine: "ollama" });
  c = loadServers(env)[0];
  assert.equal(c.engine, "ollama");
  assert.equal(c.model, "qwen2.5-coder:7b", "an Ollama model is a name, not a path");
  assert.equal(c.port, 11434);
  const lo = launchOf(c);
  assert.deepEqual(lo.args, ["serve"]);
  assert.equal(lo.env.OLLAMA_HOST, "127.0.0.1:11434", "bound to loopback");
  assert.equal(lo.env.OLLAMA_CONTEXT_LENGTH, String(c.ctx));
  fs.writeFileSync(path.join(env.CROWDCODE_CONFIG_DIR, "config.json"), JSON.stringify({ servers: [{ name: "x", model: "m", engine: "tgi" }] }));
  assert.throws(() => loadServers(env), /"engine" must be one of vllm, llama.cpp, ollama/);
});

/** A fake fetch over an in-memory "hub": redirects to a CDN host, ranges, a gate that records hosts. */
function fakeHub(files) {
  const hosts = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    hosts.push(u.host);
    if (u.host === "huggingface.co" && u.pathname.includes("/resolve/main/")) {
      const name = decodeURIComponent(u.pathname.split("/resolve/main/")[1]);
      assert.equal(init.redirect, "manual", "redirects are followed by CrowdCode™, one hop at a time");
      return new Response(null, { status: 302, headers: { location: `https://us.aws.cdn.hf.co/x/${encodeURIComponent(name)}` } });
    }
    if (u.host === "us.aws.cdn.hf.co") {
      assert.equal(init.headers?.authorization, undefined, "the token never goes to the CDN");
      const data = files[decodeURIComponent(u.pathname.split("/").pop())];
      const range = /bytes=(\d+)-/.exec(init.headers?.range ?? "");
      return range ? new Response(data.subarray(Number(range[1])), { status: 206 }) : new Response(data, { status: 200 });
    }
    if (u.pathname.includes("/tree/main")) {
      return Response.json(Object.entries(files).map(([p, d]) => ({ type: "file", path: p, size: d.length, ...(p.endsWith(".safetensors") || p.endsWith(".gguf") ? { lfs: { oid: createHash("sha256").update(d).digest("hex"), size: d.length } } : {}) })));
    }
    if (u.pathname === "/api/models") {
      return Response.json([{ id: "someone/Tiny-Coder-GGUF" }, { id: "ggml-org/Tiny-Coder-GGUF" }, { id: "other/Unrelated-GGUF" }]);
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, hosts };
}

test("NVIDIA Nemotron: hybrid Mamba models get their parsers and vLLM settings, and a context cache only for their attention layers", () => {
  // Nemotron 3 Nano's config (the fields that matter): 52 layers, 6 with attention.
  const config = { model_type: "nemotron_h", hybrid_override_pattern: "MEMEM*EMEMEM*EMEMEM*EMEMEM*EMEMEM*EMEMEMEM*EMEMEMEME", num_attention_heads: 32, num_key_value_heads: 2, head_dim: 128, hidden_size: 2688, max_position_embeddings: 262144, n_routed_experts: 128, num_experts_per_tok: 6, moe_intermediate_size: 1856 };
  const arch = archFromConfig(config, 31.6);
  assert.equal(arch.layers, 52);
  assert.equal(arch.attnLayers, 6);
  assert.ok(arch.active > 2.5 && arch.active < 5, `about 3.5B active, got ${arch.active}`);
  assert.equal(kvBytesPerToken(arch), 2 * 6 * 2 * 128 * 2, "6 attention layers, not 52");
  assert.equal(parserFor("nemotron_h", "NVIDIA-Nemotron-3-Nano-30B-A3B-BF16"), "qwen3_coder");
  assert.equal(parserFor("nemotron_h", "NVIDIA-Nemotron-Nano-9B-v2"), null, "Nano v2 needs NVIDIA's plugin: text tool calls");
  assert.ok(vllmArgsFor("nemotron_h", "NVIDIA-Nemotron-3-Nano-4B-BF16").includes("nemotron_v3"));
  assert.equal(vllmArgsFor("qwen3", "Qwen3-8B"), null);
  // The catalog has them for coding, general work and media, with Ollama's names.
  const lightning = catalogEntry("nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16");
  const nano = catalogEntry("NVIDIA-Nemotron-3-Nano-30B-A3B-BF16");
  assert.equal(lightning.role, "coder");
  assert.equal(nano.ollama, "nemotron-3-nano:30b");
  assert.equal(catalogEntry("nvidia/Nemotron-3-Nano-Omni-30B-A3B-Reasoning-BF16").role, "media");
  // A 96 GB GPU runs it in BF16 on vLLM; a 24 GB one can't hold its 22 GB 4-bit build with room to work.
  const big = scoreModel(nano, GPU(96, "RTX PRO 6000 Blackwell", 1792), { engines: ALL });
  assert.equal(big.engine, "vllm");
  assert.equal(big.how, "BF16");
  assert.equal(big.trainable, false);
  assert.ok(big.notes.some((n) => /does not fine-tune/.test(n)));
  assert.equal(scoreModel(nano, GPU(24), { engines: ALL }).where, "cpu");
  assert.ok(scoreModel(catalogEntry("nvidia/NVIDIA-Nemotron-3-Nano-4B-BF16"), GPU(12, "RTX 4070", 504), { engines: ALL }).score >= 80);
  // The vLLM settings go with the model: switching to Nemotron adds them, switching away removes them, the person's own stay.
  const root = tmpRoot();
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: path.join(root, "cfg") };
  const dir = path.join(root, "NVIDIA-Nemotron-3-Nano-30B-A3B-BF16");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  const hw = GPU(96, "RTX PRO 6000 Blackwell", 1792);
  useModel(dir, { env, score: big, entry: nano, engine: "vllm", hw });
  let c = loadServers(env)[0];
  assert.equal(c.env.TOOL_PARSER, "qwen3_coder");
  assert.deepEqual(c.args, ["--trust-remote-code", "--mamba-ssm-cache-dtype", "float32", "--reasoning-parser", "nemotron_v3"]);
  assert.ok(Number(c.env.KV_CACHE.replace("G", "")) <= 4, `a small cache for 6 attention layers: ${c.env.KV_CACHE}`);
  const cfgFile = path.join(root, "cfg", "config.json");
  const saved = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  saved.servers[0].args.push("--enforce-eager");
  fs.writeFileSync(cfgFile, JSON.stringify(saved));
  const q7 = catalogEntry("Qwen/Qwen2.5-Coder-7B-Instruct");
  const qdir = path.join(root, "Qwen2.5-Coder-7B-Instruct");
  fs.mkdirSync(qdir);
  fs.writeFileSync(path.join(qdir, "config.json"), "{}");
  useModel(qdir, { env, score: scoreModel(q7, hw, { engines: ALL, only: "vllm" }), entry: q7, engine: "vllm", hw });
  c = loadServers(env)[0];
  assert.deepEqual(c.args, ["--enforce-eager"]);
  assert.equal(c.env.TOOL_PARSER, "hermes");
});

test("hf: downloads resume, are checked against the hub's SHA-256, and each redirect host is fetched by CrowdCode™", async () => {
  const weights = Buffer.alloc(300_000, 7);
  const hub = fakeHub({ "config.json": Buffer.from("{}"), "model.safetensors": weights, "tokenizer.json": Buffer.from("{}"), "pytorch_model.bin": Buffer.from("pickle") });
  const root = tmpRoot();
  const dest = path.join(root, "Tiny");
  // A previous, interrupted download left half the weights.
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "model.safetensors.part"), weights.subarray(0, 120_000));
  const seen = [];
  const r = await hfDownload("org/Tiny", dest, { env: {}, fetchImpl: hub.fetchImpl, onProgress: (p) => seen.push(p.done) });
  assert.equal(r.bytes, weights.length + 4);
  assert.deepEqual(fs.readFileSync(path.join(dest, "model.safetensors")), weights);
  assert.ok(!fs.existsSync(path.join(dest, "pytorch_model.bin")), "never pickled weights");
  assert.ok(hub.hosts.includes("us.aws.cdn.hf.co"));
  // A corrupted file is refused and removed.
  const bad = fakeHub({ "config.json": Buffer.from("{}"), "model.safetensors": weights });
  const orig = bad.fetchImpl;
  const tamper = async (url, init) => {
    const res = await orig(url, init);
    return new URL(url).host === "us.aws.cdn.hf.co" && url.includes("safetensors") ? new Response(Buffer.alloc(weights.length, 9), { status: 200 }) : res;
  };
  await assert.rejects(hfDownload("org/Tiny", path.join(root, "Bad"), { env: {}, fetchImpl: tamper }), /checksum mismatch/);
  assert.ok(!fs.existsSync(path.join(root, "Bad", "model.safetensors")));
  // fetchHops refuses endless redirects.
  await assert.rejects(fetchHops("https://huggingface.co/a", {}, { fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://huggingface.co/a" } }) }), /too many redirects/);
});

test("downloads: a connection that drops mid-file resumes by itself; Ollama pulls are tried again only for network errors", async () => {
  const root = tmpRoot();
  const weights = Buffer.alloc(4096, 3);
  const hub = fakeHub({ "config.json": Buffer.from("{}"), "model.safetensors": weights });
  let drops = 0;
  const flaky = async (url, init) => {
    if (new URL(url).host === "us.aws.cdn.hf.co" && url.includes("safetensors") && !init.headers?.range && drops++ === 0) {
      // Half the file, then the read times out (as a stalled Wi-Fi connection does).
      const body = new ReadableStream({
        start(c) {
          c.enqueue(weights.subarray(0, 1000));
          c.error(Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "read" }) }));
        },
      });
      return new Response(body, { status: 200 });
    }
    return hub.fetchImpl(url, init);
  };
  const notes = [];
  const dest = path.join(root, "Tiny");
  await hfDownload("org/Tiny", dest, { env: {}, fetchImpl: flaky, retryWaitsMs: [1], onProgress: (p) => p.retry && notes.push(p) });
  assert.deepEqual(fs.readFileSync(path.join(dest, "model.safetensors")), weights);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].reason, "read ETIMEDOUT");
  // Out of tries: one clear message, the download kept to resume.
  const dead = async (url, init) => (new URL(url).host === "us.aws.cdn.hf.co" ? Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT", syscall: "connect" } })) : hub.fetchImpl(url, init));
  await assert.rejects(hfDownload("org/Tiny", path.join(root, "Dead"), { env: {}, fetchImpl: dead, retryWaitsMs: [1, 1] }), /the connection failed 3 times \(connect ETIMEDOUT\).*resumes where it stopped/);
  // A refusal or a bad file is not a network error.
  assert.equal(networkError(new Error("downloading x: 404")), false);
  assert.equal(networkError(Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_BODY_TIMEOUT" } })), true);
  assert.equal(pullRetryable(new Error("max retries exceeded: read tcp 10.0.0.2:51234->104.18.1.1:443: read: connection timed out")), true);
  assert.equal(pullRetryable(new Error("pull model manifest: file does not exist")), false);
  assert.equal(pullRetryable(Object.assign(new Error("bad request"), { status: 400 })), false);
});

test("hf: a GGUF build is found by quantization, from trusted publishers first, split files kept together", async () => {
  const hub = fakeHub({ "Tiny-Coder-Q4_K_M-00001-of-00002.gguf": Buffer.from("a"), "Tiny-Coder-Q4_K_M-00002-of-00002.gguf": Buffer.from("b"), "Tiny-Coder-Q8_0.gguf": Buffer.from("c"), "mmproj-Tiny.gguf": Buffer.from("d") });
  const g = await hfFindGguf("org/Tiny-Coder", "Q4_K_M", { env: {}, fetchImpl: hub.fetchImpl });
  assert.equal(g.repo, "ggml-org/Tiny-Coder-GGUF");
  assert.deepEqual(g.files.map((f) => f.path), ["Tiny-Coder-Q4_K_M-00001-of-00002.gguf", "Tiny-Coder-Q4_K_M-00002-of-00002.gguf"]);
  assert.deepEqual((await hfFindGguf("org/Tiny-Coder", "Q8_0", { env: {}, fetchImpl: hub.fetchImpl })).files.map((f) => f.path), ["Tiny-Coder-Q8_0.gguf"]);
  assert.equal(await hfFindGguf("org/Tiny-Coder", "Q2_K", { env: {}, fetchImpl: hub.fetchImpl }), null);  // NVIDIA names its repos with their precision (…-BF16); the GGUF builds go without it.
  assert.equal((await hfFindGguf("org/Tiny-Coder-BF16", "Q8_0", { env: {}, fetchImpl: hub.fetchImpl })).repo, "ggml-org/Tiny-Coder-GGUF");
});

const freePort = () =>
  new Promise((res) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

/** A stand-in for `llama-server` or `ollama serve` (by its own name). */
function fakeRuntime(root, kind) {
  const f = path.join(root, kind === "ollama" ? "ollama" : "llama-server");
  fs.writeFileSync(
    f,
    `#!/usr/bin/env node
const http = require("node:http");
const a = process.argv.slice(2);
const at = (k) => a[a.indexOf(k) + 1];
const ollama = ${kind === "ollama"};
const port = ollama ? Number(process.env.OLLAMA_HOST.split(":")[1]) : Number(at("--port"));
const pulled = new Set(), loaded = new Set();
http.createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const j = b ? JSON.parse(b) : {};
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: (ollama ? [...pulled] : [at("--alias")]).map((id) => ({ id, object: "model", owned_by: ollama ? "library" : "llamacpp" })) }));
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [...pulled].map((name) => ({ name })) }));
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [...loaded].map((name) => ({ name })) }));
    if (req.url === "/api/pull") { pulled.add(j.model); res.write(JSON.stringify({ status: "pulling", total: 10, completed: 5 }) + "\\n"); return res.end(JSON.stringify({ status: "success" }) + "\\n"); }
    if (req.url === "/api/generate") { if (j.keep_alive === 0) loaded.delete(j.model); return res.end("{}"); }
    res.end("{}");
  });
}).listen(port, "127.0.0.1", () => require("node:fs").writeFileSync(process.env.MARK ?? "/dev/null", JSON.stringify(a)));
process.on("SIGTERM", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return f;
}

const answersAt = async (port) => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(500) })).ok;
  } catch {
    return false;
  }
};

test("runtimes: llama.cpp and Ollama start and stop with CrowdCode™; Ollama pulls a missing model", posixScripts, async () => {
  const root = tmpRoot();
  const stateDir = path.join(root, "state");
  const sessionDir = path.join(stateDir, "sessions", "s1");
  fs.mkdirSync(sessionDir, { recursive: true });
  const gguf = path.join(root, "tiny-q4_k_m.gguf");
  fs.writeFileSync(gguf, "GGUF");
  const lp = await freePort();
  const op = await freePort();
  const cfg = path.join(root, "cfg");
  fs.mkdirSync(cfg);
  fs.writeFileSync(
    path.join(cfg, "config.json"),
    JSON.stringify({
      servers: [
        { name: "coder", engine: "llama.cpp", model: gguf, bin: fakeRuntime(root, "llama.cpp"), port: lp, ctx: 16384 },
        { name: "media", role: "media", engine: "ollama", model: "tiny-vision:1b", bin: fakeRuntime(root, "ollama"), port: op },
      ],
    }),
  );
  const servers = loadServers({ ...process.env, CROWDCODE_CONFIG_DIR: cfg });
  const checked = [];
  const h = startServers({ servers, stateDir, sessionDir, hostCheck: (host) => (checked.push(host), true) });
  try {
    await h.ready("coder");
    await h.ready("media");
    assert.ok(await answersAt(lp));
    const models = await (await fetch(`http://127.0.0.1:${op}/v1/models`)).json();
    assert.deepEqual(models.data.map((m) => m.id), ["tiny-vision:1b"], "Ollama pulled the missing model");
    assert.deepEqual(checked, ["registry.ollama.ai"], "after Enclawed's host rule allowed its registry");
  } finally {
    const stopped = await h.stop({ graceMs: 3000 });
    assert.deepEqual(stopped.sort(), ["coder", "media"]);
  }
  assert.ok(!(await answersAt(lp)) && !(await answersAt(op)), "both stopped with CrowdCode™");

  // Someone else's Ollama: used, never stopped; the model CrowdCode™ loaded is unloaded.
  const theirs = await freePort();
  const { spawn } = await import("node:child_process");
  const other = spawn(fakeRuntime(root, "ollama"), ["serve"], { env: { ...process.env, OLLAMA_HOST: `127.0.0.1:${theirs}` }, stdio: "ignore" });
  try {
    for (let i = 0; i < 50 && !(await answersAt(theirs)); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const h2 = startServers({ servers: [{ ...servers[1], port: theirs, baseUrl: `http://127.0.0.1:${theirs}/v1` }], stateDir, sessionDir, hostCheck: () => true });
    await h2.ready("media");
    const stopped = await h2.stop({ graceMs: 1000 });
    assert.deepEqual(stopped, ["media (unloaded tiny-vision:1b)"]);
    assert.ok(await answersAt(theirs), "their Ollama keeps running");
  } finally {
    other.kill();
  }
  // Enclawed's policy refuses the registry: no pull, a clear error.
  const p3 = await freePort();
  const h3 = startServers({ servers: [{ ...servers[1], port: p3, baseUrl: `http://127.0.0.1:${p3}/v1` }], stateDir, sessionDir, hostCheck: () => false });
  await assert.rejects(h3.ready("media"), /does not allow registry\.ollama\.ai/);
  await h3.stop({ graceMs: 2000 });
});

test("install: the llama.cpp build matches the computer (CUDA up to the driver's), and unpacking stays in its folder", async () => {
  const { pickLlamaAssets, untarGz } = await import("../src/install-runtime.mjs");
  const names = [
    "llama-b1-bin-ubuntu-cuda-12.8-x64.tar.gz",
    "llama-b1-bin-ubuntu-cuda-13.5-x64.tar.gz",
    "cudart-llama-b1-bin-ubuntu-cuda-12.8-x64.tar.gz",
    "cudart-llama-b1-bin-ubuntu-cuda-13.5-x64.tar.gz",
    "llama-b1-bin-ubuntu-vulkan-x64.tar.gz",
    "llama-b1-bin-ubuntu-x64.tar.gz",
    "llama-b1-bin-macos-arm64.tar.gz",
    "llama-b1-bin-win-cpu-x64.zip",
  ].map((name) => ({ name, url: `https://x/${name}`, size: 1, sha256: null }));
  const pick = (o) => pickLlamaAssets(names, o).map((a) => a.name);
  assert.deepEqual(pick({ platform: "linux", arch: "x64", cuda: "13.2" }), ["llama-b1-bin-ubuntu-cuda-12.8-x64.tar.gz", "cudart-llama-b1-bin-ubuntu-cuda-12.8-x64.tar.gz"], "a 13.2 driver cannot run a 13.5 build");
  assert.deepEqual(pick({ platform: "linux", arch: "x64", cuda: "13.6" })[0], "llama-b1-bin-ubuntu-cuda-13.5-x64.tar.gz");
  assert.deepEqual(pick({ platform: "linux", arch: "x64", cuda: "11.8" }), ["llama-b1-bin-ubuntu-vulkan-x64.tar.gz"], "an old driver: Vulkan");
  assert.deepEqual(pick({ platform: "linux", arch: "x64", cuda: null }), ["llama-b1-bin-ubuntu-x64.tar.gz"]);
  assert.deepEqual(pick({ platform: "darwin", arch: "arm64" }), ["llama-b1-bin-macos-arm64.tar.gz"]);

  // A tar with a normal file, a directory, and an entry trying to escape.
  const zlib = await import("node:zlib");
  const entry = (name, body, type = "0") => {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write("0000755\0", 100);
    h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    h.write(type, 156);
    return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  };
  const root = tmpRoot();
  const good = zlib.gzipSync(Buffer.concat([entry("build/", Buffer.alloc(0), "5"), entry("build/bin/llama-server", Buffer.from("#!/bin/sh\n")), Buffer.alloc(1024)]));
  untarGz(good, root);
  assert.equal(fs.readFileSync(path.join(root, "build", "bin", "llama-server"), "utf8"), "#!/bin/sh\n");
  const evil = zlib.gzipSync(Buffer.concat([entry("../../escape", Buffer.from("x")), Buffer.alloc(1024)]));
  assert.throws(() => untarGz(evil, path.join(root, "sub")), /outside the folder/);
});

test("servers: a model is asked for by name only where CrowdCode™ chose it (llama.cpp, Ollama, AirLLM)", () => {
  assert.equal(modelToAsk({ kind: "url", baseUrl: "http://gpu.lan:8000/v1", model: null }), null, "a server at an address: its own choice (this crashed sessions before 1.0.4)");
  assert.equal(modelToAsk({ kind: "local", model: "/m/Qwen2.5-Coder-7B-Instruct" }), null, "vLLM picks the newest fine-tuning round itself");
  assert.equal(modelToAsk({ kind: "local", engine: "llama.cpp", model: "/m/qwen-q4_k_m.gguf" }), "qwen-q4_k_m");
  assert.equal(modelToAsk({ kind: "local", engine: "ollama", model: "qwen3:8b" }), "qwen3:8b");
  assert.equal(modelToAsk(null), null);
});

test("shared model: sessions opening at the same moment start the server once and share it; it stops with the last of them", posixScripts, async () => {
  const os = await import("node:os");
  const { spawn } = await import("node:child_process");
  const root = tmpRoot();
  const stateDir = path.join(root, "state");
  const gguf = path.join(root, "tiny-q4_k_m.gguf");
  fs.writeFileSync(gguf, "GGUF");
  const port = await freePort();
  const cfg = path.join(root, "cfg");
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ servers: [{ name: "coder", engine: "llama.cpp", model: gguf, bin: fakeRuntime(root, "llama.cpp"), port, ctx: 8192 }] }));
  const session = (id) => {
    const dir = path.join(stateDir, "sessions", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ pid: process.pid, host: os.hostname() }));
    return dir;
  };
  let launches = 0;
  const counting = (...a) => {
    launches++;
    return spawn(...a);
  };
  const start = (id) => startServers({ servers: loadServers({ ...process.env, CROWDCODE_CONFIG_DIR: cfg }), stateDir, sessionDir: session(id), spawnImpl: counting, hostCheck: () => true });
  const [a, b, c] = [start("a"), start("b"), start("c")];
  try {
    const ready = await Promise.all([a, b, c].map((h) => h.ready("coder")));
    assert.equal(launches, 1, "one model server for all three");
    assert.equal(ready.flat().filter((r) => r.started).length, 1, "the others found it and used it");
    assert.ok(await answersAt(port));
    assert.deepEqual(await a.stop({ graceMs: 3000 }), [], "still used by b and c: not stopped");
    assert.deepEqual(await b.stop({ graceMs: 3000 }), []);
    assert.ok(await answersAt(port), "c still has its model");
  } finally {
    // The last session's stop stops it (a's and b's session folders are gone: closed sessions).
    fs.rmSync(path.join(stateDir, "sessions", "a"), { recursive: true, force: true });
    fs.rmSync(path.join(stateDir, "sessions", "b"), { recursive: true, force: true });
    assert.deepEqual(await c.stop({ graceMs: 3000 }), ["coder"]);
  }
  assert.ok(!(await answersAt(port)));
});

test("launch lock: one holder at a time; a lock left by a session that is gone is taken over", async () => {
  const stateDir = path.join(tmpRoot(), "state");
  const release = await launchLock(stateDir, "coder");
  let second = false;
  const p = launchLock(stateDir, "coder", { pollMs: 20 }).then((r) => {
    second = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(second, false, "waits while the first holds it");
  release();
  (await p)();
  // A crashed session's lock (its process is gone).
  const os = await import("node:os");
  fs.writeFileSync(path.join(stateDir, "servers", "coder.lock"), JSON.stringify({ pid: 2 ** 22 + 4242, host: os.hostname(), at: Date.now() }));
  const r3 = await launchLock(stateDir, "coder", { pollMs: 20, waitMs: 2000 });
  r3();
});
