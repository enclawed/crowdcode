// Training everywhere: which tier the trainer picks for the machine (scripts/crowdcode-train.py
// plan, measured inputs given), which models count as trainable (catalog.mjs), and the
// pieces of `ccode install trainer` (install-runtime.mjs), with downloads mocked.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { catalogEntry, scoreModel, trainTierFor } from "../src/catalog.mjs";
import { TRAIN_SCRIPT } from "../src/finetune.mjs";
import { amdGpus, detectHardware } from "../src/hardware.mjs";
import { installTrainer, installUv, pickUvAsset, TORCH_CUDA, trainerInfo, trainerPlan, trainerPython, TRAINER_PINS } from "../src/install-runtime.mjs";
import { tmpRoot } from "./helpers.mjs";

const quiet = { write() {} };
const python3 = ["python3", "/usr/bin/python3"].find((p) => spawnSync(p, ["-c", "import json, struct"]).status === 0);

/** A checkpoint folder with only what `plan` reads: config.json and safetensors headers (no tensor data). */
function fakeCheckpoint(root, { hidden, layers, inter, vocab, tie = false, heads = 32, kv = 8 }) {
  const dir = path.join(root, `ckpt-${hidden}x${layers}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ model_type: "qwen2", hidden_size: hidden, num_hidden_layers: layers, intermediate_size: inter, vocab_size: vocab, num_attention_heads: heads, num_key_value_heads: kv, tie_word_embeddings: tie }));
  const t = {};
  let off = 0;
  const add = (name, shape) => {
    const n = shape.reduce((a, b) => a * b, 1) * 2;
    t[name] = { dtype: "BF16", shape, data_offsets: [off, off + n] };
    off += n;
  };
  add("model.embed_tokens.weight", [vocab, hidden]);
  if (!tie) {
    add("lm_head.weight", [vocab, hidden]);
  }
  add("model.norm.weight", [hidden]);
  const kvDim = (hidden / heads) * kv;
  for (let i = 0; i < layers; i++) {
    const p = `model.layers.${i}`;
    add(`${p}.self_attn.q_proj.weight`, [hidden, hidden]);
    add(`${p}.self_attn.k_proj.weight`, [kvDim, hidden]);
    add(`${p}.self_attn.v_proj.weight`, [kvDim, hidden]);
    add(`${p}.self_attn.o_proj.weight`, [hidden, hidden]);
    add(`${p}.mlp.gate_proj.weight`, [inter, hidden]);
    add(`${p}.mlp.up_proj.weight`, [inter, hidden]);
    add(`${p}.mlp.down_proj.weight`, [hidden, inter]);
    add(`${p}.input_layernorm.weight`, [hidden]);
    add(`${p}.post_attention_layernorm.weight`, [hidden]);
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

test("train tiers: the first that fits, from free GPU memory and RAM; the CPU only for small models", { skip: !python3 && "no python3" }, () => {
  const root = tmpRoot("tiers-");
  // Shaped like Qwen2.5-Coder-32B (32.8B parameters) and -1.5B.
  const big = fakeCheckpoint(root, { hidden: 5120, layers: 64, inter: 27648, vocab: 152064, heads: 40, kv: 8 });
  const small = fakeCheckpoint(root, { hidden: 1536, layers: 28, inter: 8960, vocab: 151936, tie: true, heads: 12, kv: 2 });
  const gpu = (gb, bnb = 1) => ["--assume-device", "cuda", "--assume-gpu-free-gb", String(gb), "--assume-bnb", String(bnb), "--assume-ram-gb", "64", "--tokens", "8192"];
  const p96 = plan(big, gpu(96));
  assert.ok(p96.params_b > 32 && p96.params_b < 34, `parameters counted from the headers: ${p96.params_b}`);
  assert.equal(p96.tier, "bf16");
  assert.match(p96.reason, /BF16 model on the GPU: needs about \d+/);
  assert.equal(plan(big, gpu(48)).tier, "qlora", "too big for BF16 in 48 GB: 4 bits");
  const noBnb = plan(big, gpu(48, 0));
  assert.equal(noBnb.tier, "stream", "no bitsandbytes (AMD, vLLM's Python): one layer at a time");
  assert.match(noBnb.tiers.find((t) => t.tier === "qlora").why, /no bitsandbytes/);
  assert.equal(plan(big, gpu(12)).tier, "stream", "a 12 GB GPU still streams a 32B model");
  // No GPU: a small model on the CPU; a 32B one nowhere (days on a CPU), unless asked for.
  const cpuArgs = ["--assume-device", "cpu", "--assume-ram-gb", "64", "--tokens", "4096"];
  assert.equal(plan(small, cpuArgs).tier, "cpu");
  const none = plan(big, cpuArgs);
  assert.equal(none.tier, null);
  assert.match(none.tiers.find((t) => t.tier === "cpu").why, /up to ~8B/);
  assert.equal(plan(big, [...cpuArgs, "--tier", "cpu"]).tier, "cpu", "--tier cpu forces it");
  // vLLM's Python (no training environment): bf16 only.
  const vllmOnly = plan(big, [...gpu(48), "--allow", "bf16"]);
  assert.equal(vllmOnly.tier, null);
  assert.match(vllmOnly.tiers.find((t) => t.tier === "stream").why, /ccode install trainer/);
  assert.equal(plan(small, [...gpu(24), "--allow", "bf16"]).tier, "bf16");
  // Longer examples need more: the same GPU moves to a lower tier.
  const tight = ["--assume-device", "cuda", "--assume-gpu-free-gb", "72", "--assume-bnb", "1", "--assume-ram-gb", "64"];
  assert.equal(plan(big, [...tight, "--tokens", "1024"]).tier, "bf16");
  assert.equal(plan(big, [...tight, "--tokens", "32768"]).tier, "qlora");
});

test("trainable: every coding model with a tier that fits here, whatever its runtime or quantization", () => {
  const nvidia = (gb) => ({ gpus: [{ name: "GPU", totalGb: gb, usedGb: 0, bandwidth: 1000, fp8: true }], ramGb: 64, accelerator: "nvidia" });
  const q32 = catalogEntry("Qwen/Qwen2.5-Coder-32B-Instruct");
  const q7 = catalogEntry("Qwen/Qwen2.5-Coder-7B-Instruct");
  const q480 = catalogEntry("Qwen/Qwen3-Coder-480B-A35B-Instruct");
  assert.equal(trainTierFor(q32, nvidia(96)), "bf16");
  assert.equal(trainTierFor(q32, nvidia(32)), "qlora");
  assert.equal(trainTierFor(q32, nvidia(12)), "stream");
  assert.equal(trainTierFor(q480, nvidia(96)), "stream", "the largest coder, one layer at a time");
  assert.equal(trainTierFor(q32, { ...nvidia(32), accelerator: "amd" }), "stream", "AMD: no 4-bit tier (bitsandbytes is NVIDIA's here)");
  assert.equal(trainTierFor(q7, { ...nvidia(24), accelerator: "amd" }), "bf16");
  const mac = (gb) => ({ gpus: [{ name: "Apple M3", totalGb: gb * 0.75, usedGb: 0, bandwidth: 100, fp8: false }], ramGb: gb, accelerator: "apple", unified: true });
  assert.equal(trainTierFor(q7, mac(16)), "mlx", "a 16 GB MacBook Air: a 7B model with MLX");
  assert.equal(trainTierFor(catalogEntry("Qwen/Qwen2.5-Coder-1.5B-Instruct"), { gpus: [], ramGb: 16, accelerator: "cpu" }), "cpu");
  assert.equal(trainTierFor(q7, { gpus: [], ramGb: 32, accelerator: "cpu" }), "cpu");
  assert.equal(trainTierFor(q32, { gpus: [], ramGb: 256, accelerator: "cpu" }), null, "a 32B model on a CPU: no");
  // Not media models; not (yet) the Nemotron hybrids.
  assert.equal(trainTierFor(catalogEntry("nvidia/Nemotron-3-Nano-Omni-30B-A3B-Reasoning-BF16"), nvidia(96)), null);
  assert.equal(trainTierFor(catalogEntry("nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16"), nvidia(96)), null);
  // GGUF and quantized builds train on their original weights: trainable, with a note saying so.
  const gguf = scoreModel({ ...q7, source: "gguf" }, nvidia(24));
  assert.equal(gguf.trainable, true);
  assert.equal(gguf.trainTier, "bf16");
  assert.ok(gguf.notes.some((n) => /downloads its original weights/.test(n)), gguf.notes.join("; "));
  const awq = scoreModel({ ...q32, quantized: "AWQ" }, nvidia(24));
  assert.equal(awq.trainable, true);
  assert.ok(awq.notes.some((n) => /original weights/.test(n)));
  const macScore = scoreModel(q7, mac(16));
  assert.equal(macScore.trainable, true);
  assert.equal(macScore.trainTier, "mlx");
});

test("install trainer: PyTorch built for this computer, pinned; Intel Macs get a clear no", () => {
  const cu = trainerPlan({ platform: "linux", arch: "x64", accelerator: "nvidia", cuda: "13.2" });
  assert.equal(cu.kind, "cuda");
  assert.equal(cu.index, "https://download.pytorch.org/whl/cu132");
  assert.equal(cu.torch, TRAINER_PINS.torch);
  assert.ok(cu.packages.includes(`bitsandbytes==${TRAINER_PINS.bitsandbytes}`));
  assert.ok(cu.packages.every((p) => /==/.test(p)), "every package pinned");
  assert.equal(trainerPlan({ platform: "linux", arch: "x64", accelerator: "nvidia", cuda: "13.9" }).index, "https://download.pytorch.org/whl/cu135", "the newest build the driver runs");
  assert.equal(trainerPlan({ platform: "linux", arch: "arm64", accelerator: "nvidia", cuda: "13.0" }).index, "https://download.pytorch.org/whl/cu132", "DGX Spark (CUDA 13.0): a 13.x build, by minor-version compatibility");
  const old = trainerPlan({ platform: "linux", arch: "x64", accelerator: "nvidia", cuda: "12.8" });
  assert.equal(old.index, "https://download.pytorch.org/whl/cu126");
  assert.equal(old.torch, TORCH_CUDA.at(-1).torch, "CUDA 12 drivers: the older pinned PyTorch");
  assert.equal(trainerPlan({ platform: "linux", arch: "x64", accelerator: "nvidia", cuda: "11.8" }).kind, "cpu");
  const rocm = trainerPlan({ platform: "linux", arch: "x64", accelerator: "amd" });
  assert.equal(rocm.kind, "rocm");
  assert.match(rocm.index, /\/rocm\d/);
  assert.ok(!rocm.packages.some((p) => p.startsWith("bitsandbytes")));
  const mac = trainerPlan({ platform: "darwin", arch: "arm64", accelerator: "apple" });
  assert.equal(mac.kind, "mps");
  assert.equal(mac.index, null, "macOS: PyPI's PyTorch (with Metal)");
  assert.ok(mac.packages.includes(`mlx-lm==${TRAINER_PINS["mlx-lm"]}`), "mlx-lm only on Apple silicon");
  assert.ok(!cu.packages.some((p) => p.startsWith("mlx")));
  assert.throws(() => trainerPlan({ platform: "darwin", arch: "x64" }), /Intel Macs/);
  assert.equal(trainerPlan({ platform: "linux", arch: "x64", accelerator: "cpu" }).index, "https://download.pytorch.org/whl/cpu");
});

/** A tar entry (regular file or directory). */
function entry(name, body, type = "0") {
  const h = Buffer.alloc(512);
  h.write(name, 0);
  h.write("0000755\0", 100);
  h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  h.write(type, 156);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

test("install trainer: uv from its release, checked; the environment made with it, in CrowdCode™'s own folder", { skip: process.platform === "win32" }, async () => {
  const name = "uv-x86_64-unknown-linux-gnu.tar.gz";
  assert.equal(pickUvAsset([{ name: "uv-aarch64-apple-darwin.tar.gz" }, { name }, { name: `${name}.sha256` }], { platform: "linux", arch: "x64" }).name, name);
  assert.equal(pickUvAsset([{ name }], { platform: "linux", arch: "riscv64" }), null);
  const tgz = zlib.gzipSync(Buffer.concat([entry("uv-x86_64-unknown-linux-gnu/", Buffer.alloc(0), "5"), entry("uv-x86_64-unknown-linux-gnu/uv", Buffer.from("#!/bin/sh\n")), Buffer.alloc(1024)]));
  const sha = createHash("sha256").update(tgz).digest("hex");
  const urls = [];
  const fetchFor = (digest) => async (u) => {
    urls.push(u);
    return u.includes("api.github.com") ? new Response(JSON.stringify({ assets: [{ name, browser_download_url: `https://gh/${name}`, size: tgz.length, digest }] })) : new Response(tgz);
  };
  const dir = tmpRoot("uv-");
  const uv = await installUv({ dir, stdout: quiet, fetchImpl: fetchFor(`sha256:${sha}`), platform: "linux", arch: "x64" });
  assert.equal(uv, path.join(dir, "uv", TRAINER_PINS.uv, "uv-x86_64-unknown-linux-gnu", "uv"));
  assert.ok(urls[0].endsWith(`/releases/tags/${TRAINER_PINS.uv}`), "the pinned release");
  await assert.rejects(installUv({ dir: tmpRoot(), stdout: quiet, fetchImpl: fetchFor(`sha256:${"0".repeat(64)}`), platform: "linux", arch: "x64" }), /checksum mismatch/);
  await assert.rejects(installUv({ dir: tmpRoot(), stdout: quiet, fetchImpl: fetchFor(null), platform: "linux", arch: "x64" }), /checksum missing/);

  // The environment: `uv venv` with CrowdCode™'s Python, PyTorch from its CUDA index, the rest
  // pinned, uv's cache and settings in the trainer's folder, then a check that PyTorch loads.
  const root = tmpRoot("trainer-");
  const calls = [];
  const check = { torch: "2.16.0+cu132", cuda: "13.2", gpu: "RTX", bnb: true, mlx: false };
  const runStep = async (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env });
    if (args[0] === "venv") {
      fs.mkdirSync(path.join(args[3], "bin"), { recursive: true });
      fs.writeFileSync(path.join(args[3], "bin", "python"), `#!/bin/sh\necho '${JSON.stringify(check)}'\n`, { mode: 0o755 });
    }
  };
  const r = await installTrainer({ dir: root, stdout: quiet, platform: "linux", arch: "x64", accelerator: "nvidia", cuda: "13.2", getPython: async () => "/own/python3", getUv: async () => "/own/uv", runStep });
  assert.equal(r.python, trainerPython(root));
  assert.equal(r.kind, "cuda");
  assert.deepEqual(calls[0].args, ["venv", "--python", "/own/python3", path.join(root, "trainer", "venv")]);
  assert.deepEqual(calls[1].args.slice(-3), ["--index-url", "https://download.pytorch.org/whl/cu132", `torch==${TRAINER_PINS.torch}`]);
  assert.ok(calls[2].args.includes(`transformers==${TRAINER_PINS.transformers}`) && calls[2].args.includes(`bitsandbytes==${TRAINER_PINS.bitsandbytes}`));
  assert.ok(calls.every((c) => c.cmd === "/own/uv" && c.env.UV_CACHE_DIR === path.join(root, "trainer", "cache") && c.env.UV_NO_CONFIG === "1"), "uv's cache and settings stay in the trainer's folder");
  assert.equal(trainerInfo(root).kind, "cuda");
  assert.deepEqual(trainerInfo(root).check, check);
  // Another build for this computer (a new GPU): the environment is made again, not mixed.
  calls.length = 0;
  await installTrainer({ dir: root, stdout: quiet, platform: "linux", arch: "x64", accelerator: "cpu", getPython: async () => "/own/python3", getUv: async () => "/own/uv", runStep });
  assert.equal(calls[0].args[0], "venv", "made again");
  assert.equal(trainerInfo(root).kind, "cpu");
  // PyTorch that does not load: an error, and no record of an installed environment.
  const broken = tmpRoot("trainer-");
  const badStep = async (cmd, args) => {
    if (args[0] === "venv") {
      fs.mkdirSync(path.join(args[3], "bin"), { recursive: true });
      fs.writeFileSync(path.join(args[3], "bin", "python"), "#!/bin/sh\necho 'ImportError: libcuda' >&2\nexit 1\n", { mode: 0o755 });
    }
  };
  await assert.rejects(installTrainer({ dir: broken, stdout: quiet, platform: "linux", arch: "x64", accelerator: "cpu", getPython: async () => "/p", getUv: async () => "/u", runStep: badStep }), /PyTorch does not load/);
  assert.equal(trainerInfo(broken), null);
});

test("hardware: AMD GPUs from the amdgpu driver's own files", async () => {
  const root = tmpRoot("drm-");
  const card = (n, files) => {
    fs.mkdirSync(path.join(root, n, "device"), { recursive: true });
    for (const [k, v] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, n, "device", k), `${v}\n`);
    }
  };
  card("card0", { vendor: "0x1002", mem_info_vram_total: 24 * 2 ** 30, mem_info_vram_used: 2 ** 30, product_name: "AMD Radeon RX 7900 XTX" });
  card("card1", { vendor: "0x1002", mem_info_vram_total: 512 * 2 ** 20 }); // integrated
  card("card2", { vendor: "0x10de", mem_info_vram_total: 24 * 2 ** 30 });
  fs.mkdirSync(path.join(root, "card0-DP-1"));
  const g = amdGpus({ root });
  assert.deepEqual(g, [{ name: "AMD Radeon RX 7900 XTX", totalMb: 24 * 1024, usedMb: 1024 }]);
  assert.deepEqual(amdGpus({ root: path.join(root, "none") }), []);
  if (process.platform === "linux") {
    const hw = await detectHardware({ runImpl: async () => null, amdImpl: () => g });
    assert.equal(hw.accelerator, "amd");
    assert.equal(hw.gpus[0].totalGb, 24);
  }
});

test("WSL: nvidia-smi is found in /usr/lib/wsl/lib when it is not on PATH", async () => {
  const { nvidiaSmi } = await import("../src/hardware.mjs");
  const only = (p) => (f) => f === p;
  assert.equal(nvidiaSmi({ env: { PATH: "/usr/bin:/bin" }, exists: only("/usr/lib/wsl/lib/nvidia-smi") }), "/usr/lib/wsl/lib/nvidia-smi");
  assert.equal(nvidiaSmi({ env: { PATH: "/usr/bin:/bin" }, exists: only("/usr/bin/nvidia-smi") }), "nvidia-smi", "on PATH: the PATH one");
  assert.equal(nvidiaSmi({ env: { PATH: "/usr/bin" }, exists: () => false }), "nvidia-smi", "none: as before (fails, no GPU)");
});
