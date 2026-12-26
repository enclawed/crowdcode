// Serving a fine-tuning round with each runtime (internal/train-everywhere.md, section 3).
// Every round is a PEFT LoRA adapter trained on the model's original weights; how a
// runtime uses it:
//
// - vLLM: load_lora_adapter, and scripts/vllm-serve.sh loads every round on each start
//   (finetune.mjs; nothing here);
// - llama.cpp: the adapter converted to a GGUF LoRA by llama.cpp's own
//   convert_lora_to_gguf.py, from the same llama.cpp release (its git tag) as the
//   llama-server CrowdCode™ runs, fetched once and checked file by file against the
//   tag's git tree, run in CrowdCode™'s training environment with the base's config;
//   llama-server then starts with --lora FILE (servers.mjs launchOf);
// - Ollama: a model built from the served one with ADAPTER (the same GGUF LoRA) in a
//   Modelfile, `ollama create crowdcode-<model>-rNNNN`, served under that name; removed
//   with the round;
// - MLX (macOS): the adapter in mlx-lm's own layout (the trainer's `mlx-adapter`: the same
//   factors, transposed) in the round's mlx/ folder; mlx_lm.server starts with
//   --adapter-path (servers.mjs launchOf).
//
// The round in use survives restarts as vLLM's do: a round's manifest records, per
// runtime, the served model it was prepared for and its file or name (serving), and
// loadServers picks the newest such round for each llama.cpp, Ollama or MLX server.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ROUND_MANIFEST = "crowdcode-round.json";
const ROUND_DIR = /^crowdcode-lora-r(\d{4,})$/;
/** The runtimes a round is prepared for here (vLLM loads the PEFT adapter itself). */
export const PREPARED_RUNTIMES = ["llama.cpp", "ollama", "mlx"];
/** The GGUF LoRA's file name in a round's folder. */
export const GGUF_LORA = "adapter.gguf";
/** The folder in a round's folder with the adapter in mlx-lm's layout (adapters.safetensors, adapter_config.json). */
export const MLX_ADAPTER = "mlx";
const REPO = "ggml-org/llama.cpp";

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

/**
 * The newest round prepared for server `s` (this computer's llama.cpp or Ollama), or null:
 * { name, lora } (llama.cpp: the GGUF LoRA file), { name, ollama, lora } (Ollama: the model name built with it),
 * { name, mlx } (MLX: the folder mlx_lm.server takes with --adapter-path).
 * Read-only: nothing is created (loadServers calls it).
 */
export function activeRound(stateDir, s) {
  if (!s || s.kind !== "local" || !PREPARED_RUNTIMES.includes(s.engine) || !stateDir) {
    return null;
  }
  const dir = path.join(stateDir, "adapters");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const rounds = names.filter((n) => ROUND_DIR.test(n)).sort((a, b) => Number(ROUND_DIR.exec(b)[1]) - Number(ROUND_DIR.exec(a)[1]));
  for (const n of rounds) {
    const sv = readJson(path.join(dir, n, ROUND_MANIFEST))?.serving?.[s.engine];
    if (!sv || sv.model !== s.model) {
      continue;
    }
    if (s.engine === "mlx") {
      const ad = sv.adapter ? path.join(dir, n, sv.adapter) : null;
      if (ad && fs.existsSync(path.join(ad, "adapters.safetensors"))) {
        return { name: n, mlx: ad };
      }
      continue;
    }
    const lora = sv.lora ? path.join(dir, n, sv.lora) : null;
    if (s.engine === "llama.cpp") {
      if (lora && fs.existsSync(lora)) {
        return { name: n, lora };
      }
      continue;
    }
    if (sv.name) {
      return { name: n, ollama: sv.name, lora: lora && fs.existsSync(lora) ? lora : null };
    }
  }
  return null;
}

/** The Ollama model a round is served as: crowdcode-<served model>-rNNNN (Ollama's name rules: lower case, a-z 0-9 . _ -). */
export function ollamaRoundName(model, round) {
  const slug = String(model)
    .toLowerCase()
    .replace(/^(hf\.co|huggingface\.co|registry\.ollama\.ai\/library)\//, "")
    .replace(/:latest$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  const r = ROUND_DIR.exec(round)?.[1] ?? String(round).replace(/\D/g, "");
  return `crowdcode-${slug}-r${r}`;
}

/** The Modelfile that builds the served model with a round's GGUF LoRA. */
export function modelfileFor(from, lora) {
  const q = (v) => (/[\s"]/.test(v) ? `"${String(v).replace(/(["\\])/g, "\\$1")}"` : v);
  return `FROM ${q(from)}\nADAPTER ${q(lora)}\n`;
}

/** The llama.cpp release (git tag, "b12927") of the llama-server at `bin`: from its folder's name, else its --version. */
export function llamaCppTag(bin, { realpath = fs.realpathSync, version = null } = {}) {
  let p = String(bin ?? "");
  try {
    p = realpath(p);
  } catch {
    // not there (or on PATH, by name): the path as given
  }
  const m = /llama-(b\d+)(?:-bin|[\\/])|llama\.cpp[\\/](b\d+)(?:[\\/]|$)/.exec(p);
  if (m) {
    return m[1] ?? m[2];
  }
  const v = /version:\s*(\d+)/.exec(version ?? "")?.[1];
  return v ? `b${v}` : null;
}

/** Ask the llama-server at `bin` for its version line. */
export function llamaServerVersion(bin) {
  return new Promise((resolve) => {
    let out = "";
    const c = spawn(bin, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.on("data", (b) => (out += b));
    c.stderr.on("data", (b) => (out += b));
    c.on("error", () => resolve(""));
    c.on("close", () => resolve(out));
  });
}

/** The files of a llama.cpp tag the converter needs: the script, its conversion package and gguf-py. */
export const converterFile = (p) => p === "convert_lora_to_gguf.py" || p.startsWith("conversion/") || p.startsWith("gguf-py/gguf/");

/** Git's id of a file's content (what a git tree lists): sha1("blob <size>\0" + bytes). */
export const gitBlobSha = (buf) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");

/**
 * llama.cpp's convert_lora_to_gguf.py at release `tag`, in <root>/convert-<tag> (fetched once):
 * every file checked against the tag's git tree (its blob id). Returns the script's path.
 * `fetchImpl` goes through Enclawed's egress guard (hosts: api.github.com, raw.githubusercontent.com).
 */
export async function ensureLoraConverter(tag, { root, fetchImpl = fetch, onInfo = null } = {}) {
  if (!/^b\d+$/.test(tag ?? "")) {
    throw new Error(`not a llama.cpp release tag: ${tag}`);
  }
  const dir = path.join(root, `convert-${tag}`);
  const script = path.join(dir, "convert_lora_to_gguf.py");
  if (fs.existsSync(path.join(dir, ".complete")) && fs.existsSync(script)) {
    return script;
  }
  const tr = await fetchImpl(`https://api.github.com/repos/${REPO}/git/trees/${tag}?recursive=1`, { headers: { accept: "application/vnd.github+json" } });
  if (!tr.ok) {
    throw new Error(`GitHub: ${tr.status} listing llama.cpp ${tag}`);
  }
  const tree = await tr.json();
  if (tree.truncated) {
    throw new Error(`GitHub listed llama.cpp ${tag} only in part`);
  }
  const files = (tree.tree ?? []).filter((x) => x.type === "blob" && converterFile(x.path));
  if (!files.some((f) => f.path === "convert_lora_to_gguf.py")) {
    throw new Error(`llama.cpp ${tag} has no convert_lora_to_gguf.py`);
  }
  onInfo?.(`fetching llama.cpp ${tag}'s adapter converter (${files.length} files, ${Math.round(files.reduce((s, f) => s + (f.size ?? 0), 0) / 1e5) / 10} MB) …`);
  const tmp = `${dir}.part-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  let next = 0;
  const worker = async () => {
    for (;;) {
      const f = files[next++];
      if (!f) {
        return;
      }
      const r = await fetchImpl(`https://raw.githubusercontent.com/${REPO}/${tag}/${f.path.split("/").map(encodeURIComponent).join("/")}`);
      if (!r.ok) {
        throw new Error(`GitHub: ${r.status} for llama.cpp ${tag}/${f.path}`);
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (gitBlobSha(buf) !== f.sha) {
        throw new Error(`llama.cpp ${tag}/${f.path}: not the file the tag's tree lists (checksum mismatch); nothing installed`);
      }
      const out = path.join(tmp, f.path);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, buf, { mode: 0o644 });
    }
  };
  try {
    await Promise.all(Array.from({ length: 8 }, worker));
    fs.writeFileSync(path.join(tmp, ".complete"), `${tag}\n`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return script;
}

/**
 * How the converter is run: { cmd, args, env }. `python`: CrowdCode™'s training environment
 * (it has PyTorch, transformers, safetensors and numpy, all the converter needs); -s: not the
 * person's own packages; no GPU (CUDA_VISIBLE_DEVICES empty); the base's config and tokenizer
 * from `base` (the original weights the adapter was trained on).
 */
export function convertCommand({ python, script, base, adapter, out }) {
  // NO_LOCAL_GGUF unset: the converter's own gguf-py (the same tag), never another installed gguf package.
  return { cmd: python, args: ["-s", script, "--base", base, "--outfile", out, "--outtype", "f16", adapter], env: { CUDA_VISIBLE_DEVICES: "" }, unset: ["NO_LOCAL_GGUF", "PYTHONPATH"] };
}

/** Run a program; resolves { ok, stdout, stderr }. */
export function runProgram(cmd, args, { env = {}, unset = [], cwd = undefined, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const e = { ...process.env, ...env };
    for (const k of unset) {
      delete e[k];
    }
    const c = spawnImpl(cmd, args, { env: e, cwd, stdio: ["ignore", "pipe", "pipe"] });
    c.stdout?.on("data", (b) => (stdout += b));
    c.stderr?.on("data", (b) => (stderr += b));
    c.on("error", (err) => resolve({ ok: false, stdout, stderr: `${stderr}${err.message}` }));
    c.on("close", (code) => resolve({ ok: code === 0, stdout, stderr }));
  });
}

/** Convert the PEFT adapter in `adapter` to a GGUF LoRA `out`; throws with the converter's last lines. */
export async function convertToGguf({ python, script, base, adapter, out, run = runProgram }) {
  const c = convertCommand({ python, script, base, adapter, out });
  const r = await run(c.cmd, c.args, { env: c.env, unset: c.unset });
  if (!r.ok || !fs.existsSync(out)) {
    const tail = `${r.stderr}`.split("\n").filter((l) => l.trim() && !/^INFO:|Writing:/.test(l)).slice(-6).join("\n");
    throw new Error(`converting the round for llama.cpp failed:\n${tail}`);
  }
  return out;
}

/** The environment that points the ollama program at server `s` (its own address, never another Ollama). */
export const ollamaEnv = (s) => ({ ...(s.env ?? {}), OLLAMA_HOST: `127.0.0.1:${s.port}` });

/** `ollama create NAME -f Modelfile` against server `s`: the served model with the round's GGUF LoRA. */
export async function ollamaCreate(s, { name, lora, dir, run = runProgram }) {
  const file = path.join(dir, "Modelfile");
  fs.writeFileSync(file, modelfileFor(s.model, lora), { mode: 0o600 });
  const r = await run(s.bin ?? "ollama", ["create", name, "-f", file], { env: ollamaEnv(s), cwd: dir });
  if (!r.ok) {
    throw new Error(`ollama create ${name} failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
  }
  return name;
}

/** `ollama rm NAME` against server `s` (a round's model, when the round is removed). */
export async function ollamaRemove(s, name, { run = runProgram } = {}) {
  if (!/^crowdcode-/.test(name)) {
    throw new Error(`${name} is not a model CrowdCode™ built`);
  }
  const r = await run(s.bin ?? "ollama", ["rm", name], { env: ollamaEnv(s) });
  return r.ok || /not found/i.test(r.stderr);
}

/**
 * MLX: how a round's PEFT adapter is written in mlx-lm's layout ({ cmd, args, env }): the
 * trainer's `mlx-adapter` in CrowdCode™'s training environment (it has MLX on a Mac), no GPU.
 */
export function mlxAdapterCommand({ python, script, base, adapter, out }) {
  return { cmd: python, args: ["-s", script, "mlx-adapter", "--adapter", adapter, "--base", base, "--out", out], env: { CUDA_VISIBLE_DEVICES: "" }, unset: ["PYTHONPATH"] };
}

/** Write round `adapter` for MLX into `out` (MLX_ADAPTER); throws with the trainer's last lines. */
export async function convertToMlx({ python, script, base, adapter, out, run = runProgram }) {
  const c = mlxAdapterCommand({ python, script, base, adapter, out });
  const r = await run(c.cmd, c.args, { env: c.env, unset: c.unset });
  if (!r.ok || !fs.existsSync(path.join(out, "adapters.safetensors"))) {
    const tail = `${r.stderr}`.split("\n").filter((l) => l.trim()).slice(-6).join("\n");
    throw new Error(`preparing the round for MLX failed:\n${tail}`);
  }
  return out;
}

/** Where the converter is kept: next to the llama.cpp releases CrowdCode™ installs. */
export const converterRoot = (home = os.homedir()) => path.join(home, ".local", "share", "crowdcode", "runtimes", "llama.cpp");
