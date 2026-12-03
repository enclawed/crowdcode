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
import { catalogEntry, CATALOG, kvBytesPerToken, scoreModel, tokensPerSecond } from "../src/catalog.mjs";
import { fetchHops, hfDownload, hfFindGguf } from "../src/hf.mjs";
import { localModel, useModel } from "../src/models-command.mjs";
import { launchOf, loadServers, servedName, startServers } from "../src/servers.mjs";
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

test("hf: a GGUF build is found by quantization, from trusted publishers first, split files kept together", async () => {
  const hub = fakeHub({ "Tiny-Coder-Q4_K_M-00001-of-00002.gguf": Buffer.from("a"), "Tiny-Coder-Q4_K_M-00002-of-00002.gguf": Buffer.from("b"), "Tiny-Coder-Q8_0.gguf": Buffer.from("c"), "mmproj-Tiny.gguf": Buffer.from("d") });
  const g = await hfFindGguf("org/Tiny-Coder", "Q4_K_M", { env: {}, fetchImpl: hub.fetchImpl });
  assert.equal(g.repo, "ggml-org/Tiny-Coder-GGUF");
  assert.deepEqual(g.files.map((f) => f.path), ["Tiny-Coder-Q4_K_M-00001-of-00002.gguf", "Tiny-Coder-Q4_K_M-00002-of-00002.gguf"]);
  assert.deepEqual((await hfFindGguf("org/Tiny-Coder", "Q8_0", { env: {}, fetchImpl: hub.fetchImpl })).files.map((f) => f.path), ["Tiny-Coder-Q8_0.gguf"]);
  assert.equal(await hfFindGguf("org/Tiny-Coder", "Q2_K", { env: {}, fetchImpl: hub.fetchImpl }), null);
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
