// Training and serving on Apple silicon (internal/train-everywhere.md, step 5): the trainer's
// mlx tier as its plan chooses it (unified memory given), the training environment's macOS
// install (downloads mocked), and MLX serving: mlx_lm.server's arguments, a round in mlx-lm's
// layout used on every start, and the model asked for by mlx_lm.server's own name.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { catalogEntry, scoreModel } from "../src/catalog.mjs";
import { prepareServing, TRAIN_SCRIPT } from "../src/finetune.mjs";
import { installTrainer, trainerInfo, TRAINER_PINS } from "../src/install-runtime.mjs";
import { mlxHere } from "../src/models-command.mjs";
import { activeRound, MLX_ADAPTER, mlxAdapterCommand } from "../src/round-serving.mjs";
import { ENGINES, launchOf, loadServers, MLX_PYTHON, modelToAsk } from "../src/servers.mjs";
import { sourceRepoOf } from "../src/train-source.mjs";
import { tmpRoot } from "./helpers.mjs";

const quiet = { write() {} };
const python3 = ["python3", "/usr/bin/python3"].find((p) => spawnSync(p, ["-c", "import json, struct"]).status === 0);

/** A safetensors checkpoint with only a header (shapes of a dense decoder), and its config. */
function fakeCheckpoint(root, name, { hidden, layers, inter, vocab, heads, kv, tie = false }) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ model_type: "qwen2", hidden_size: hidden, num_hidden_layers: layers, intermediate_size: inter, vocab_size: vocab, num_attention_heads: heads, num_key_value_heads: kv, tie_word_embeddings: tie }));
  const t = {};
  let off = 0;
  const add = (k, shape) => {
    const n = shape.reduce((a, b) => a * b, 1) * 2;
    t[k] = { dtype: "BF16", shape, data_offsets: [off, off + n] };
    off += n;
  };
  add("model.embed_tokens.weight", [vocab, hidden]);
  if (!tie) {
    add("lm_head.weight", [vocab, hidden]);
  }
  const hd = hidden / heads;
  for (let i = 0; i < layers; i++) {
    add(`model.layers.${i}.self_attn.q_proj.weight`, [hidden, hidden]);
    add(`model.layers.${i}.self_attn.k_proj.weight`, [kv * hd, hidden]);
    add(`model.layers.${i}.self_attn.v_proj.weight`, [kv * hd, hidden]);
    add(`model.layers.${i}.self_attn.o_proj.weight`, [hidden, hidden]);
    add(`model.layers.${i}.mlp.gate_proj.weight`, [inter, hidden]);
    add(`model.layers.${i}.mlp.up_proj.weight`, [inter, hidden]);
    add(`model.layers.${i}.mlp.down_proj.weight`, [hidden, inter]);
  }
  const head = Buffer.from(JSON.stringify(t));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(head.length));
  fs.writeFileSync(path.join(dir, "model.safetensors"), Buffer.concat([len, head]));
  return dir;
}

function plan(dir, args) {
  const r = spawnSync(python3, [TRAIN_SCRIPT, "plan", "--base", dir, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

test("mlx tier: Apple silicon trains with MLX on unified memory, in BF16 when it fits, else 4 bits", { skip: !python3 && "no python3" }, () => {
  const root = tmpRoot();
  const small = fakeCheckpoint(root, "q15", { hidden: 1536, layers: 28, inter: 8960, vocab: 151936, tie: true, heads: 12, kv: 2 });
  const q7 = fakeCheckpoint(root, "q7", { hidden: 3584, layers: 28, inter: 18944, vocab: 152064, heads: 28, kv: 4 });
  // A Mac: no CUDA, MLX with this much unified memory available.
  const mac = (gb) => ["--assume-device", "cpu", "--assume-ram-gb", String(gb), "--assume-mlx-gb", String(gb), "--tokens", "2048"];
  const p = plan(small, mac(16));
  assert.equal(p.tier, "mlx");
  assert.match(p.reason, /MLX on unified memory, the model in BF16: needs about [\d.]+ GB, [\d.]+ GB unified memory available/);
  assert.equal(p.tiers.find((t) => t.tier === "mlx").quant, null);
  for (const t of ["bf16", "qlora", "stream"]) {
    assert.equal(p.tiers.find((x) => x.tier === t).fits, false, `${t}: no CUDA on a Mac`);
  }
  const p7 = plan(q7, mac(16));
  assert.equal(p7.tier, "mlx", "a 7B model on a 16 GB MacBook Air");
  assert.equal(p7.tiers.find((t) => t.tier === "mlx").quant, 4, "in 4 bits: BF16 (15 GB) does not fit");
  assert.match(p7.reason, /4 bits \(QLoRA\)/);
  assert.equal(plan(q7, mac(64)).tiers.find((t) => t.tier === "mlx").quant, null, "64 GB: BF16");
  // Not a Mac (no MLX here): said in plain words, never chosen.
  const linux = plan(small, ["--assume-device", "cpu", "--assume-ram-gb", "64", "--tokens", "2048"]);
  assert.equal(linux.tier, "cpu");
  assert.match(linux.tiers.find((t) => t.tier === "mlx").why, /Apple silicon only/);
  // The training environment's Python on a Mac lists mlx among its tiers; vLLM's Python never has it.
  assert.equal(plan(small, [...mac(16), "--allow", "bf16"]).tier, null);
});

test("trainable on a Mac: catalog's trainTierFor says mlx; --engine mlx scores the safetensors in BF16 on Apple silicon only", () => {
  const mac = { gpus: [{ name: "Apple M3", totalGb: 12, usedGb: 0, bandwidth: 100, fp8: false }], ramGb: 16, accelerator: "apple", unified: true };
  const q15 = catalogEntry("Qwen/Qwen2.5-Coder-1.5B-Instruct");
  const s = scoreModel(q15, mac, { only: "mlx" });
  assert.equal(s.engine, "mlx");
  assert.equal(s.how, "BF16");
  assert.equal(s.trainTier, "mlx");
  assert.notEqual(scoreModel(q15, mac).engine, "mlx", "never chosen unasked: llama.cpp and Ollama stay the defaults");
  assert.equal(scoreModel({ ...q15, source: "gguf" }, mac, { only: "mlx" }).score, 0, "a GGUF file: not for MLX");
  const nvidia = { gpus: [{ name: "GPU", totalGb: 24, usedGb: 0, bandwidth: 1000, fp8: true }], ramGb: 64, accelerator: "nvidia" };
  assert.equal(scoreModel(q15, nvidia, { only: "mlx" }).score, 0);
  const home = tmpRoot();
  const env = { XDG_CONFIG_HOME: path.join(home, "cfg"), CROWDCODE_STATE_DIR: path.join(home, "state") };
  assert.equal(mlxHere(env, { platform: "darwin", arch: "arm64" }), true);
  assert.equal(mlxHere(env, { platform: "linux", arch: "x64" }), false);
  assert.equal(mlxHere(env, { platform: "darwin", arch: "x64" }), false, "Intel Macs: no MLX");
});

test("install trainer on a Mac: PyPI's PyTorch (Metal), MLX and mlx-lm pinned; a note when MLX sees no Metal", { skip: process.platform === "win32" }, async () => {
  const root = tmpRoot();
  const calls = [];
  let check = { torch: "2.16.0", cuda: null, gpu: null, mps: true, bnb: false, mlx: true, metal: true };
  const runStep = async (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env });
    if (args[0] === "venv") {
      fs.mkdirSync(path.join(args[3], "bin"), { recursive: true });
      fs.writeFileSync(path.join(args[3], "bin", "python"), `#!/bin/sh\necho '${JSON.stringify(check)}'\n`, { mode: 0o755 });
    }
  };
  const out = [];
  const stdout = { write: (t) => out.push(t) };
  const r = await installTrainer({ dir: root, stdout, platform: "darwin", arch: "arm64", accelerator: "apple", getPython: async () => "/own/python3", getUv: async () => "/own/uv", runStep });
  assert.equal(r.kind, "mps");
  const torch = calls.find((c) => c.args.includes(`torch==${TRAINER_PINS.torch}`));
  assert.ok(!torch.args.includes("--index-url"), "PyPI's macOS wheel (it has Metal)");
  const pkgs = calls.find((c) => c.args.some((a) => a.startsWith("mlx-lm==")));
  assert.ok(pkgs.args.includes(`mlx==${TRAINER_PINS.mlx}`) && pkgs.args.includes(`mlx-lm==${TRAINER_PINS["mlx-lm"]}`));
  assert.equal(TRAINER_PINS.mlx, "0.33.0");
  assert.equal(TRAINER_PINS["mlx-lm"], "0.32.2");
  assert.ok(!pkgs.args.some((a) => a.startsWith("bitsandbytes")), "no bitsandbytes on a Mac");
  assert.equal(trainerInfo(root).check.metal, true);
  assert.ok(!out.join("").includes("does not see Metal"));
  check = { ...check, metal: false };
  out.length = 0;
  await installTrainer({ dir: tmpRoot(), stdout, platform: "darwin", arch: "arm64", accelerator: "apple", getPython: async () => "/p", getUv: async () => "/u", runStep });
  assert.match(out.join(""), /MLX does not see Metal/);
});

/** A config with one MLX server and a state folder with a round prepared for it (or not). */
function mlxSetup({ prepared = true, model = "/models/Qwen2.5-Coder-1.5B-Instruct" } = {}) {
  const root = tmpRoot();
  const state = path.join(root, "state");
  const cfg = path.join(root, "cfg", "crowdcode");
  fs.mkdirSync(cfg, { recursive: true });
  const dir = path.join(state, "adapters", "crowdcode-lora-r0003");
  fs.mkdirSync(path.join(dir, MLX_ADAPTER), { recursive: true });
  fs.writeFileSync(path.join(dir, "adapter_config.json"), "{}");
  if (prepared) {
    fs.writeFileSync(path.join(dir, MLX_ADAPTER, "adapters.safetensors"), "x");
  }
  fs.writeFileSync(path.join(dir, "crowdcode-round.json"), JSON.stringify({ serving: { mlx: { model, adapter: MLX_ADAPTER } } }));
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ servers: [{ name: "coder", engine: "mlx", model }] }));
  return { root, state, dir, env: { XDG_CONFIG_HOME: path.join(root, "cfg"), CROWDCODE_STATE_DIR: state } };
}

test("MLX serving: mlx_lm.server from the training environment, offline, the newest round with --adapter-path, asked for as default_model", () => {
  assert.ok(ENGINES.includes("mlx"));
  const m = mlxSetup();
  const [s] = loadServers(m.env);
  assert.equal(s.engine, "mlx");
  assert.equal(s.port, 8088);
  assert.equal(s.bin, MLX_PYTHON());
  assert.deepEqual(s.round, { name: "crowdcode-lora-r0003", mlx: path.join(m.dir, MLX_ADAPTER) });
  const l = launchOf(s);
  assert.equal(l.cmd, MLX_PYTHON());
  assert.deepEqual(l.args, ["-s", "-m", "mlx_lm.server", "--model", "/models/Qwen2.5-Coder-1.5B-Instruct", "--host", "127.0.0.1", "--port", "8088", "--adapter-path", path.join(m.dir, MLX_ADAPTER)]);
  assert.equal(l.env.HF_HUB_OFFLINE, "1", "a request naming another model never downloads it");
  assert.equal(modelToAsk(s), "default_model", "mlx_lm.server's name for the model and adapter it started with");
  // Not prepared (its file missing), or prepared for another model: started without it.
  const n = mlxSetup({ prepared: false });
  assert.equal(loadServers(n.env)[0].round, undefined);
  assert.ok(!launchOf(loadServers(n.env)[0]).args.includes("--adapter-path"));
  assert.equal(activeRound(m.state, { ...s, model: "/models/other" }), null);
  assert.equal(activeRound(m.state, { ...s, kind: "ssh" }), null);
});

test("prepareServing for MLX: the trainer writes the round in mlx-lm's layout (mlx/), recorded for the server", async () => {
  const c = mlxAdapterCommand({ python: "/t/python", script: "/s/crowdcode-train.py", base: "/models/Q", adapter: "/a/r1", out: "/a/r1/mlx" });
  assert.deepEqual(c.args, ["-s", "/s/crowdcode-train.py", "mlx-adapter", "--adapter", "/a/r1", "--base", "/models/Q", "--out", "/a/r1/mlx"]);
  assert.equal(c.env.CUDA_VISIBLE_DEVICES, "");
  const seen = [];
  const sv = await prepareServing({ server: { engine: "mlx", model: "/models/Q" }, dir: "/a/r1", round: "crowdcode-lora-r0001", base: "/models/Q", python: "/t/python", toMlx: async (o) => seen.push(o) });
  assert.deepEqual(sv, { mlx: { model: "/models/Q", adapter: MLX_ADAPTER } });
  assert.equal(seen[0].python, "/t/python");
  assert.equal(seen[0].adapter, "/a/r1");
  assert.equal(seen[0].out, path.join("/a/r1", MLX_ADAPTER));
  assert.equal(seen[0].script, TRAIN_SCRIPT);
  await assert.rejects(prepareServing({ server: { engine: "mlx", model: "/m" }, dir: "/a", round: "r", base: "/m", python: "/p", toMlx: async () => { throw new Error("preparing the round for MLX failed:\nboom"); } }), /boom/);
});

test("train-source for MLX: the served safetensors; an MLX 4-bit conversion trains on the original its card names", async () => {
  const root = tmpRoot();
  const plain = path.join(root, "Qwen2.5-Coder-1.5B-Instruct");
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, "config.json"), JSON.stringify({ model_type: "qwen2" }));
  assert.deepEqual(await sourceRepoOf({ engine: "mlx", model: plain }, { info: null }), { repo: null, dir: plain, how: "the served weights" });
  const q4 = path.join(root, "Qwen2.5-Coder-1.5B-Instruct-4bit");
  fs.mkdirSync(q4, { recursive: true });
  fs.writeFileSync(path.join(q4, "config.json"), JSON.stringify({ model_type: "qwen2", quantization: { group_size: 64, bits: 4 } }));
  fs.writeFileSync(path.join(q4, "README.md"), "---\nbase_model: Qwen/Qwen2.5-Coder-1.5B-Instruct\n---\n");
  const w = await sourceRepoOf({ engine: "mlx", model: q4 }, { info: null });
  assert.equal(w.repo, "Qwen/Qwen2.5-Coder-1.5B-Instruct");
  assert.match(w.how, /MLX 4-bit/);
});
