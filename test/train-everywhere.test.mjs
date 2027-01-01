// Training every coding model (internal/train-everywhere.md, steps 2-4): the original
// weights a GGUF or quantized model trains on (train-source.mjs), each round served by
// the runtime that runs the model (round-serving.mjs: llama.cpp's GGUF LoRA, Ollama's
// Modelfile), and the regression gate's decision on scores from the training environment.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { gateDecision, prepareServing, removeRound } from "../src/finetune.mjs";
import { activeRound, convertCommand, converterFile, ensureLoraConverter, gitBlobSha, llamaCppTag, modelfileFor, ollamaCreate, ollamaRoundName } from "../src/round-serving.mjs";
import { launchOf, loadServers, servedName } from "../src/servers.mjs";
import { cardBaseModel, catalogFromGgufName, completeWeights, OLLAMA_SOURCES, sourceRepoOf, trainingWeights } from "../src/train-source.mjs";
import { tmpRoot } from "./helpers.mjs";

const mkModel = (dir, { quant = null, readme = null, sharded = false } = {}) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ model_type: "qwen2", ...(quant ? { quantization_config: { quant_method: quant } } : {}) }));
  if (sharded) {
    fs.writeFileSync(path.join(dir, "model.safetensors.index.json"), JSON.stringify({ weight_map: { a: "model-00001-of-00002.safetensors", b: "model-00002-of-00002.safetensors" } }));
    fs.writeFileSync(path.join(dir, "model-00001-of-00002.safetensors"), "x");
  } else {
    fs.writeFileSync(path.join(dir, "model.safetensors"), "x");
  }
  if (readme) {
    fs.writeFileSync(path.join(dir, "README.md"), readme);
  }
  return dir;
};

test("train-source: a model card's base_model (one repo; a list of one; none or several: none)", () => {
  assert.equal(cardBaseModel("---\nlicense: apache-2.0\nbase_model: Qwen/Qwen2.5-Coder-1.5B-Instruct\n---\n# x"), "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  assert.equal(cardBaseModel("---\nbase_model:\n- Qwen/Qwen2.5-Coder-7B-Instruct\ntags: [a]\n---\n"), "Qwen/Qwen2.5-Coder-7B-Instruct");
  assert.equal(cardBaseModel("---\nbase_model: ['meta-llama/Llama-3.1-8B-Instruct']\n---\n"), "meta-llama/Llama-3.1-8B-Instruct");
  assert.equal(cardBaseModel("---\nbase_model:\n- a/b\n- c/d\n---\n"), null, "a merge of several: no single original");
  assert.equal(cardBaseModel("---\nlicense: mit\n---\n"), null);
  assert.equal(cardBaseModel("# no front matter\nbase_model: a/b"), null);
});

test("train-source: GGUF files and folders are matched to the catalog by exact name only", () => {
  assert.equal(catalogFromGgufName("/m/Qwen2.5-Coder-1.5B-Instruct-GGUF/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf").id, "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  assert.equal(catalogFromGgufName("/m/x/Qwen2.5-Coder-7B-Instruct-Q8_0.gguf").id, "Qwen/Qwen2.5-Coder-7B-Instruct");
  assert.equal(catalogFromGgufName("/m/Qwen2.5-Coder-32B-Instruct-GGUF/model-00001-of-00003.gguf").id, "Qwen/Qwen2.5-Coder-32B-Instruct", "the folder names it");
  assert.equal(catalogFromGgufName("/m/x/Qwen2.5-Coder-1.5B-Instruct-abliterated-Q4_K_M.gguf"), null, "a changed version is not the original");
  assert.equal(catalogFromGgufName("/m/x/my-model.gguf"), null);
  assert.equal(OLLAMA_SOURCES["qwen2.5-coder:1.5b"], "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  assert.equal(OLLAMA_SOURCES["qwen2.5-coder:latest"], "Qwen/Qwen2.5-Coder-7B-Instruct");
});

test("train-source: which original weights each runtime's model trains on; never a guess", async () => {
  const root = tmpRoot();
  const cards = {
    "Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF": { quantized: null, tags: ["gguf"], baseModel: ["Qwen/Qwen2.5-Coder-1.5B-Instruct"] },
    "someone/Coder-GGUF": { quantized: null, tags: ["gguf"], baseModel: ["someone/Coder-AWQ"] },
    "someone/Coder-AWQ": { quantized: "awq", tags: [], baseModel: "someone/Coder" },
    "someone/Coder": { quantized: null, tags: [], baseModel: null },
    "merge/Thing-GGUF": { quantized: null, tags: ["gguf"], baseModel: ["a/b", "c/d"] },
  };
  const info = async (id) => {
    if (!cards[id]) {
      throw new Error("404");
    }
    return cards[id];
  };
  // vLLM, unquantized: the served folder itself.
  const plain = mkModel(path.join(root, "Qwen2.5-Coder-1.5B-Instruct"));
  assert.deepEqual(await sourceRepoOf({ engine: "vllm", model: plain }, { info }), { repo: null, dir: plain, how: "the served weights" });
  // vLLM, an AWQ checkpoint: its card's base_model.
  const awq = mkModel(path.join(root, "Coder-AWQ"), { quant: "awq", readme: "---\nbase_model: someone/Coder\n---\n" });
  assert.equal((await sourceRepoOf({ engine: "vllm", model: awq }, { info })).repo, "someone/Coder");
  const awqNoCard = mkModel(path.join(root, "Mystery-AWQ"), { quant: "awq" });
  assert.match((await sourceRepoOf({ engine: "vllm", model: awqNoCard }, { info })).error, /awq checkpoint and its model card names no original/);
  // llama.cpp: the catalog by name; a recorded GGUF repo through its card (twice: GGUF of an AWQ of the original).
  assert.equal((await sourceRepoOf({ engine: "llama.cpp", model: "/m/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf" }, { info })).repo, "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  const viaCard = await sourceRepoOf({ engine: "llama.cpp", model: "/m/x.gguf", source: "Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF" }, { info });
  assert.equal(viaCard.repo, "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  assert.match(viaCard.how, /model card names Qwen\/Qwen2.5-Coder-1.5B-Instruct as its base/);
  assert.equal((await sourceRepoOf({ engine: "llama.cpp", model: "/m/x.gguf", source: "someone/Coder-GGUF" }, { info })).repo, "someone/Coder");
  assert.equal((await sourceRepoOf({ engine: "llama.cpp", model: "/m/x.gguf", source: "Qwen/Qwen2.5-Coder-7B-Instruct" }, { info: null })).repo, "Qwen/Qwen2.5-Coder-7B-Instruct", "a catalog id needs no network");
  assert.match((await sourceRepoOf({ engine: "llama.cpp", model: "/m/x.gguf", source: "merge/Thing-GGUF" }, { info })).error, /names no single original/);
  assert.match((await sourceRepoOf({ engine: "llama.cpp", model: "/m/my-finetune-Q4_K_M.gguf" }, { info })).error, /cannot trace to its original weights/);
  // Ollama: the explicit table; hf.co builds through their card; anything else: not trained.
  assert.equal((await sourceRepoOf({ engine: "ollama", model: "qwen2.5-coder:1.5b" }, { info })).repo, "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  assert.equal((await sourceRepoOf({ engine: "ollama", model: "qwen2.5-coder" }, { info })).repo, "Qwen/Qwen2.5-Coder-7B-Instruct");
  assert.equal((await sourceRepoOf({ engine: "ollama", model: "hf.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF:Q4_K_M" }, { info })).repo, "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  assert.match((await sourceRepoOf({ engine: "ollama", model: "llama2-uncensored:7b" }, { info })).error, /not one CrowdCode™ knows/);
  // Offline, a build's card cannot be read: said, not guessed.
  assert.match((await sourceRepoOf({ engine: "llama.cpp", model: "/m/x.gguf", source: "someone/Coder-GGUF" }, { info: null })).error, /cannot be read offline/);
});

test("train-source: weights already here are used (models folder, Hugging Face cache); partial downloads are not", async () => {
  const root = tmpRoot();
  const models = path.join(root, "models");
  const hub = path.join(root, "hf", "hub");
  const snap = path.join(hub, "models--Qwen--Qwen2.5-Coder-1.5B-Instruct", "snapshots", "abc123");
  mkModel(snap);
  fs.mkdirSync(path.join(hub, "models--Qwen--Qwen2.5-Coder-1.5B-Instruct", "refs"), { recursive: true });
  fs.writeFileSync(path.join(hub, "models--Qwen--Qwen2.5-Coder-1.5B-Instruct", "refs", "main"), "abc123\n");
  const s = { engine: "llama.cpp", kind: "local", model: "/m/qwen2.5-coder-1.5b-instruct-q8_0.gguf" };
  let w = await trainingWeights(s, { info: null, modelsDir: models, env: { HF_HOME: path.join(root, "hf") } });
  assert.equal(w.dir, snap, "the Hugging Face cache");
  assert.equal(w.repo, "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  const mine = mkModel(path.join(models, "Qwen2.5-Coder-1.5B-Instruct"));
  w = await trainingWeights(s, { info: null, modelsDir: models, env: { HF_HOME: path.join(root, "hf") } });
  assert.equal(w.dir, mine, "CrowdCode™'s models folder first");
  const partial = mkModel(path.join(root, "p"), { sharded: true });
  assert.equal(completeWeights(partial), false, "a shard missing");
  w = await trainingWeights({ engine: "ollama", kind: "local", model: "qwen2.5-coder:7b" }, { info: null, modelsDir: models, env: { HF_HOME: path.join(root, "none") } });
  assert.deepEqual([w.dir, w.repo], [null, "Qwen/Qwen2.5-Coder-7B-Instruct"], "not here: to download");
});

test("round-serving: names, the Modelfile, the converter's command and its release tag", () => {
  assert.equal(ollamaRoundName("qwen2.5-coder:1.5b", "crowdcode-lora-r0003"), "crowdcode-qwen2.5-coder-1.5b-r0003");
  assert.equal(ollamaRoundName("hf.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF:Q4_K_M", "crowdcode-lora-r0012"), "crowdcode-qwen-qwen2.5-coder-1.5b-instruct-gguf-q4_k_m-r0012");
  assert.equal(ollamaRoundName("mymodel:latest", "crowdcode-lora-r0001"), "crowdcode-mymodel-r0001");
  assert.equal(modelfileFor("qwen2.5-coder:1.5b", "/s/adapters/crowdcode-lora-r0001/adapter.gguf"), "FROM qwen2.5-coder:1.5b\nADAPTER /s/adapters/crowdcode-lora-r0001/adapter.gguf\n");
  assert.equal(modelfileFor("m", "/My Files/a.gguf"), 'FROM m\nADAPTER "/My Files/a.gguf"\n', "a path with spaces is quoted");
  const c = convertCommand({ python: "/t/venv/bin/python", script: "/r/convert-b12927/convert_lora_to_gguf.py", base: "/models/Qwen2.5-Coder-1.5B-Instruct", adapter: "/w/crowdcode-lora-r0001", out: "/w/crowdcode-lora-r0001/adapter.gguf" });
  assert.deepEqual([c.cmd, ...c.args], ["/t/venv/bin/python", "-s", "/r/convert-b12927/convert_lora_to_gguf.py", "--base", "/models/Qwen2.5-Coder-1.5B-Instruct", "--outfile", "/w/crowdcode-lora-r0001/adapter.gguf", "--outtype", "f16", "/w/crowdcode-lora-r0001"]);
  assert.equal(c.env.CUDA_VISIBLE_DEVICES, "", "no GPU for a conversion");
  assert.ok(c.unset.includes("NO_LOCAL_GGUF"), "the converter's own gguf-py");
  const real = (p) => p;
  assert.equal(llamaCppTag("/h/.local/share/crowdcode/runtimes/llama.cpp/b12927/llama-b12927/llama-server", { realpath: real }), "b12927");
  assert.equal(llamaCppTag("/h/.local/share/crowdcode/runtimes/llama.cpp/b7001", { realpath: real }), "b7001");
  assert.equal(llamaCppTag("llama-server", { realpath: () => { throw new Error("ENOENT"); }, version: "version: 6543 (deadbeef)\nbuilt with cc" }), "b6543");
  assert.equal(llamaCppTag("llama-server", { realpath: () => { throw new Error("ENOENT"); }, version: "" }), null);
  assert.ok(converterFile("convert_lora_to_gguf.py") && converterFile("conversion/qwen.py") && converterFile("gguf-py/gguf/constants.py"));
  assert.ok(!converterFile("convert_hf_to_gguf.py") && !converterFile("ggml/src/ggml.c") && !converterFile("gguf-py/tests/x.py"));
});

test("round-serving: the converter is fetched once, each file checked against the tag's git tree", async () => {
  const root = tmpRoot();
  const tmpFile = path.join(root, "probe");
  fs.writeFileSync(tmpFile, "print('hi')\n");
  assert.equal(gitBlobSha(Buffer.from("print('hi')\n")), execFileSync("git", ["hash-object", tmpFile], { encoding: "utf8" }).trim(), "git's own blob id");
  const files = { "convert_lora_to_gguf.py": "print('convert')\n", "conversion/__init__.py": "x = 1\n", "gguf-py/gguf/__init__.py": "y = 2\n", "README.md": "skip me\n" };
  let tamper = false;
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    if (url.includes("/git/trees/b100")) {
      return new Response(JSON.stringify({ truncated: false, tree: Object.entries(files).map(([p, t]) => ({ path: p, type: "blob", sha: gitBlobSha(Buffer.from(t)), size: t.length })) }));
    }
    const p = url.split("/b100/")[1];
    return new Response(tamper && p === "conversion/__init__.py" ? "x = 666\n" : files[decodeURI(p)]);
  };
  tamper = true;
  await assert.rejects(ensureLoraConverter("b100", { root, fetchImpl }), /checksum mismatch/);
  assert.ok(!fs.existsSync(path.join(root, "convert-b100")), "nothing installed from a tampered tree");
  tamper = false;
  const script = await ensureLoraConverter("b100", { root, fetchImpl });
  assert.equal(fs.readFileSync(script, "utf8"), files["convert_lora_to_gguf.py"]);
  assert.ok(fs.existsSync(path.join(root, "convert-b100", "gguf-py", "gguf", "__init__.py")));
  assert.ok(!fs.existsSync(path.join(root, "convert-b100", "README.md")), "only what the converter needs");
  const before = calls;
  await ensureLoraConverter("b100", { root, fetchImpl });
  assert.equal(calls, before, "fetched once");
  await assert.rejects(ensureLoraConverter("master", { root, fetchImpl }), /not a llama.cpp release tag/);
});

/** A state dir with a round prepared for a runtime, and a config using it. */
function roundSetup(engine, model) {
  const root = tmpRoot();
  const state = path.join(root, "state");
  const cfg = path.join(root, "cfg", "crowdcode");
  fs.mkdirSync(cfg, { recursive: true });
  const dir = path.join(state, "adapters", "crowdcode-lora-r0002");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "adapter_config.json"), JSON.stringify({ r: 8, base_model_name_or_path: "/models/Qwen2.5-Coder-1.5B-Instruct" }));
  fs.writeFileSync(path.join(dir, "adapter.gguf"), "GGUF");
  const sv = engine === "ollama" ? { model, lora: "adapter.gguf", name: ollamaRoundName(model, "crowdcode-lora-r0002") } : { model, lora: "adapter.gguf" };
  fs.writeFileSync(path.join(dir, "crowdcode-round.json"), JSON.stringify({ round: "crowdcode-lora-r0002", base: "/models/Qwen2.5-Coder-1.5B-Instruct", serving: { [engine]: sv } }));
  // An older round prepared for another model: never used for this one.
  const old = path.join(state, "adapters", "crowdcode-lora-r0001");
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, "adapter_config.json"), "{}");
  fs.writeFileSync(path.join(old, "crowdcode-round.json"), JSON.stringify({ serving: { [engine]: { model: "other", lora: "adapter.gguf", name: "crowdcode-other-r0001" } } }));
  fs.writeFileSync(path.join(old, "adapter.gguf"), "GGUF");
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ servers: [{ name: "coder", engine, model, port: engine === "ollama" ? 11555 : 8085, bin: engine === "ollama" ? "ollama" : "/opt/llama-server" }] }));
  return { root, state, dir, env: { XDG_CONFIG_HOME: path.join(root, "cfg"), CROWDCODE_STATE_DIR: state } };
}

test("round-serving: the newest round prepared for a model is used on every start (llama.cpp --lora; Ollama by its name)", () => {
  const gguf = "/models/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf";
  const l = roundSetup("llama.cpp", gguf);
  const [s] = loadServers(l.env);
  assert.deepEqual(s.round, { name: "crowdcode-lora-r0002", lora: path.join(l.dir, "adapter.gguf") });
  const args = launchOf(s).args;
  assert.deepEqual(args.slice(args.indexOf("--lora"), args.indexOf("--lora") + 2), ["--lora", path.join(l.dir, "adapter.gguf")]);
  assert.equal(servedName(s), "qwen2.5-coder-1.5b-instruct-q4_k_m", "the same name as served: the adapter is applied by the server");
  fs.rmSync(path.join(l.dir, "adapter.gguf"));
  assert.equal(loadServers(l.env)[0].round, undefined, "its file gone: not used (and the older round is another model's)");
  assert.ok(!launchOf(loadServers(l.env)[0]).args.includes("--lora"));

  const o = roundSetup("ollama", "qwen2.5-coder:1.5b");
  const [so] = loadServers(o.env);
  assert.equal(so.round.ollama, "crowdcode-qwen2.5-coder-1.5b-r0002");
  assert.equal(servedName(so), "crowdcode-qwen2.5-coder-1.5b-r0002");
  assert.equal(activeRound(o.state, { ...so, kind: "ssh" }), null, "prepared here: not for another computer");
  assert.equal(activeRound(o.state, { ...so, engine: "vllm" }), null, "vLLM loads rounds itself");
});

test("round-serving: ollama create gets the Modelfile and this server's own address, never the default Ollama", async () => {
  const root = tmpRoot();
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts, modelfile: fs.readFileSync(args[3], "utf8") });
    return { ok: true, stdout: "", stderr: "" };
  };
  await ollamaCreate({ model: "qwen2.5-coder:1.5b", port: 11555, bin: "/usr/bin/ollama", env: { OLLAMA_MODELS: "/scratch/models" } }, { name: "crowdcode-qwen2.5-coder-1.5b-r0001", lora: "/s/a/adapter.gguf", dir: root, run });
  assert.equal(calls[0].cmd, "/usr/bin/ollama");
  assert.deepEqual(calls[0].args.slice(0, 2), ["create", "crowdcode-qwen2.5-coder-1.5b-r0001"]);
  assert.equal(calls[0].opts.env.OLLAMA_HOST, "127.0.0.1:11555");
  assert.equal(calls[0].opts.env.OLLAMA_MODELS, "/scratch/models");
  assert.equal(calls[0].modelfile, "FROM qwen2.5-coder:1.5b\nADAPTER /s/a/adapter.gguf\n");
});

test("prepareServing: llama.cpp gets the GGUF LoRA; Ollama also a model built with it, on an Ollama brought up for it", async () => {
  const root = tmpRoot();
  const conv = [];
  const convert = async (c) => {
    conv.push(c);
    fs.writeFileSync(c.out, "GGUF");
  };
  const l = await prepareServing({ server: { engine: "llama.cpp", model: "/m/q.gguf", bin: "/h/runtimes/llama.cpp/b12927/llama-b12927/llama-server" }, dir: root, round: "crowdcode-lora-r0001", base: "/models/Q", python: "/t/python", convert, converter: "/r/convert.py" });
  assert.deepEqual(l, { "llama.cpp": { model: "/m/q.gguf", lora: "adapter.gguf", converter: "b12927" } });
  assert.deepEqual([conv[0].base, conv[0].adapter, conv[0].script, conv[0].python], ["/models/Q", root, "/r/convert.py", "/t/python"]);
  const created = [];
  const events = [];
  const o = await prepareServing({
    server: { engine: "ollama", model: "qwen2.5-coder:1.5b", port: 11555 },
    dir: root,
    round: "crowdcode-lora-r0004",
    base: "/models/Q",
    python: "/t/python",
    convert,
    converter: "/r/convert.py",
    create: async (s, x) => {
      events.push("create");
      created.push(x);
    },
    startOllama: async () => {
      events.push("start");
      return async () => events.push("stop");
    },
  });
  assert.equal(o.ollama.name, "crowdcode-qwen2.5-coder-1.5b-r0004");
  assert.equal(created[0].lora, path.join(root, "adapter.gguf"));
  assert.deepEqual(events, ["start", "create", "stop"]);
  await assert.rejects(prepareServing({ server: { engine: "ollama", model: "m", port: 1 }, dir: root, round: "crowdcode-lora-r0005", base: "/b", python: "/p", convert: async () => { throw new Error("converting the round for llama.cpp failed:\nboom"); }, converter: "/r/c.py" }), /boom/);
  assert.equal(await prepareServing({ server: { engine: "vllm", model: "/m" }, dir: root, round: "r", base: "/m", python: "/p" }), null, "vLLM: nothing to prepare");
});

test("removeRound: the round's folder goes, and the Ollama model built with it", async () => {
  const o = roundSetup("ollama", "qwen2.5-coder:1.5b");
  const removed = [];
  const r = await removeRound("crowdcode-lora-r0002", { env: o.env, startOllama: false, remove: async (s, name) => removed.push([s.port, name]) });
  assert.deepEqual(removed, [[11555, "crowdcode-qwen2.5-coder-1.5b-r0002"]]);
  assert.ok(!fs.existsSync(o.dir));
  assert.match(r.notes[0], /removed the Ollama model crowdcode-qwen2.5-coder-1.5b-r0002/);
  await assert.rejects(removeRound("crowdcode-lora-r0099", { env: o.env }), /no round crowdcode-lora-r0099/);
});

test("gate: scores from the training environment are decided by the same rules as vLLM's", () => {
  // Items as tokenize writes them; scores as `crowdcode-train.py gate` writes them (current null: the base is current).
  const items = [
    { id: "n1", kind: "sft", role: "sft" },
    { id: "o1", kind: "pair", role: "chosen" },
    { id: "o1", kind: "pair", role: "rejected" },
    { id: "anchor-0", kind: "anchor", role: "anchor" },
    { id: "anchor-1", kind: "anchor", role: "anchor" },
  ];
  const fresh = new Set(["n1"]);
  const decide = (sc) => gateDecision({ items, base: sc.base, current: sc.current ?? sc.base, cand: sc.cand, fresh });
  // Learned the new session, kept the old correction, general coding drifted 0.02 nats/token: kept.
  let v = decide({ base: [-1.2, -0.5, -0.9, -0.8, -0.6], current: null, cand: [-0.3, -0.45, -0.95, -0.82, -0.62] });
  assert.equal(v.ok, true, v.reasons.join("; "));
  // General coding drifted 0.2: refused.
  v = decide({ base: [-1.2, -0.5, -0.9, -0.8, -0.6], current: null, cand: [-0.3, -0.45, -0.95, -1.0, -0.8] });
  assert.equal(v.ok, false);
  assert.match(v.reasons.join(" "), /general coding drifted 0.200/);
  // Forgot the earlier correction (chosen now below rejected): refused.
  v = decide({ base: [-1.2, -0.5, -0.9, -0.8, -0.6], current: [-1.1, -0.4, -0.9, -0.8, -0.6], cand: [-0.3, -0.95, -0.5, -0.8, -0.6] });
  assert.match(v.reasons.join(" "), /forgot earlier corrections: 0% right, was 100%/);
  // Learned nothing new: refused.
  v = decide({ base: [-1.2, -0.5, -0.9, -0.8, -0.6], current: null, cand: [-1.25, -0.5, -0.9, -0.8, -0.6] });
  assert.match(v.reasons.join(" "), /did not learn this round's lessons/);
});
