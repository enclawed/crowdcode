// The weights a round trains on (internal/train-everywhere.md, section 2). A LoRA adapter
// is trained on the model's original BF16 Hugging Face weights, whatever runtime serves it:
//
// - a vLLM (or AirLLM) model served from its safetensors folder: that folder, as before;
// - a GGUF model (llama.cpp, Ollama): the original it was made from: the catalog entry or
//   Hugging Face repo `ccode models use` recorded ("source"), the catalog entry its file or
//   folder is named after, the repo a GGUF build's model card names as its base
//   (`base_model`), or, for Ollama's library names, a small explicit table (catalog.mjs OLLAMA);
// - a quantized checkpoint (AWQ, GPTQ, FP8): the repo its model card names as `base_model`.
//
// Weights already here are used (CrowdCode™'s models folder, the Hugging Face cache, another
// configured model's folder); otherwise the caller downloads them once (hf.mjs: resumable,
// checked against the hub's SHA-256), after saying how big they are and asking. When the
// original cannot be told, the model cannot be trained, and the reason is given: a
// different model is never guessed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CATALOG, OLLAMA, shortName } from "./catalog.mjs";

const ID = /^[\w.-]+\/[\w.-]+$/;

/**
 * Ollama library names → the Hugging Face repo of the original weights: the catalog's names
 * (catalog.mjs OLLAMA), plus the few aliases Ollama gives the same builds. Only these: a name
 * not listed here is not guessed.
 */
export const OLLAMA_SOURCES = (() => {
  const t = {};
  for (const [id, name] of Object.entries(OLLAMA)) {
    t[name] = id;
  }
  // The same builds under Ollama's other tags (ollama.com/library/qwen2.5-coder/tags).
  Object.assign(t, {
    "qwen2.5-coder:latest": "Qwen/Qwen2.5-Coder-7B-Instruct",
    "qwen2.5-coder:1.5b-instruct": "Qwen/Qwen2.5-Coder-1.5B-Instruct",
    "qwen2.5-coder:7b-instruct": "Qwen/Qwen2.5-Coder-7B-Instruct",
    "qwen2.5-coder:14b-instruct": "Qwen/Qwen2.5-Coder-14B-Instruct",
    "qwen2.5-coder:32b-instruct": "Qwen/Qwen2.5-Coder-32B-Instruct",
    "qwen3-coder:latest": "Qwen/Qwen3-Coder-30B-A3B-Instruct",
  });
  return t;
})();

/** An Ollama name as the table keys it ("qwen2.5-coder" is "qwen2.5-coder:latest"). */
const ollamaKey = (name) => {
  const n = String(name).trim().toLowerCase().replace(/^registry\.ollama\.ai\/library\//, "");
  return n.includes(":") ? n : `${n}:latest`;
};

/** The first (only) base model a model card's front matter names, or null (none, or several: a merge). */
export function cardBaseModel(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text ?? ""));
  if (!m) {
    return null;
  }
  const lines = m[1].split(/\r?\n/);
  const i = lines.findIndex((l) => /^base_model\s*:/.test(l));
  if (i < 0) {
    return null;
  }
  const unq = (s) => s.trim().replace(/^["']|["']$/g, "");
  const inline = unq(lines[i].replace(/^base_model\s*:/, ""));
  let list;
  if (inline.startsWith("[")) {
    list = inline.replace(/^\[|\]$/g, "").split(",").map(unq).filter(Boolean);
  } else if (inline) {
    list = [inline];
  } else {
    list = [];
    for (const l of lines.slice(i + 1)) {
      const it = /^\s*-\s+(.+)$/.exec(l);
      if (!it) {
        break;
      }
      list.push(unq(it[1]));
    }
  }
  return list.length === 1 && ID.test(list[0]) ? list[0] : null;
}

/** base_model as the hub's API gives it (a string or a list): the one repo, or null. */
const oneBase = (b) => {
  const list = Array.isArray(b) ? b : b ? [b] : [];
  return list.length === 1 && ID.test(String(list[0])) ? String(list[0]) : null;
};

/** The catalog entry a GGUF file or folder is named after (exact name, quantization and -GGUF left out), or null. */
export function catalogFromGgufName(file) {
  const strip = (s) =>
    String(s)
      .replace(/\.gguf$/i, "")
      .replace(/-\d{5}-of-\d{5}$/i, "")
      .replace(/[-._](ud-)?(i?q\d[\w]*|f16|bf16|f32|mxfp4|fp16)$/i, "")
      .replace(/-gguf$/i, "")
      .toLowerCase();
  const names = [strip(path.basename(file)), strip(path.basename(path.dirname(file)))];
  for (const n of names) {
    const hit = CATALOG.find((m) => shortName(m.id).toLowerCase() === n);
    if (hit) {
      return hit;
    }
  }
  return null;
}

const readText = (f) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return null;
  }
};
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

/** A complete Hugging Face model folder: config.json and every safetensors file its index names (no partial downloads). */
export function completeWeights(dir) {
  if (!dir || !fs.existsSync(path.join(dir, "config.json"))) {
    return false;
  }
  const idx = readJson(path.join(dir, "model.safetensors.index.json"));
  if (idx?.weight_map) {
    return [...new Set(Object.values(idx.weight_map))].every((f) => fs.existsSync(path.join(dir, f)));
  }
  return fs.existsSync(path.join(dir, "model.safetensors"));
}

/** Folders where repo `id`'s weights may already be: CrowdCode™'s models folder, the Hugging Face cache, other configured models. */
export function localCandidates(id, { modelsDir = null, env = process.env, servers = [], home = os.homedir() } = {}) {
  const out = [];
  if (modelsDir) {
    out.push(path.join(modelsDir, shortName(id)));
  }
  const hub = env.HF_HUB_CACHE || path.join(env.HF_HOME || path.join(home, ".cache", "huggingface"), "hub");
  const repoDir = path.join(hub, `models--${id.replace("/", "--")}`);
  const ref = readText(path.join(repoDir, "refs", "main"))?.trim();
  if (ref) {
    out.push(path.join(repoDir, "snapshots", ref));
  }
  try {
    for (const s of fs.readdirSync(path.join(repoDir, "snapshots"))) {
      out.push(path.join(repoDir, "snapshots", s));
    }
  } catch {
    // not in the cache
  }
  for (const s of servers) {
    if (s.kind === "local" && (s.engine ?? "vllm") !== "ollama" && s.model && path.basename(s.model) === shortName(id)) {
      out.push(s.model);
    }
  }
  return [...new Set(out)];
}

/** The first complete folder of repo `id`'s weights here, or null. */
export function findLocalWeights(id, opts = {}) {
  return localCandidates(id, opts).find((d) => completeWeights(d)) ?? null;
}

/**
 * Which Hugging Face repo holds the original weights of the model server `s` runs:
 * { repo, how } (repo null and dir set: the served folder itself), or { error } (why not).
 * `info(id)`: the hub's details of a repo ({ quantized, baseModel, tags }), for GGUF builds'
 * and quantized repos' model cards (hf.mjs hfModel); null when offline.
 */
export async function sourceRepoOf(s, { info = null } = {}) {
  const engine = s.engine ?? "vllm";
  const name = engine === "ollama" ? s.model : path.basename(s.model ?? "");
  // A repo that is itself a GGUF build or quantized: its card's base model (one step, then checked again).
  const original = async (id, how, depth = 0) => {
    const cat = CATALOG.find((m) => m.id === id);
    if (cat && !cat.quantized) {
      return { repo: id, how };
    }
    if (!info) {
      return /gguf|awq|gptq|fp8|int4|int8|bnb|4bit|8bit/i.test(id) ? { error: `${id} is a quantized or GGUF build, and its model card (which names the original) cannot be read offline` } : { repo: id, how };
    }
    let m;
    try {
      m = await info(id);
    } catch (err) {
      return { error: `the model card of ${id} could not be read (${err?.message ?? err})` };
    }
    const built = m.quantized || /gguf/i.test(id) || (m.tags ?? []).includes("gguf");
    if (!built) {
      return { repo: id, how };
    }
    const b = oneBase(m.baseModel);
    if (!b) {
      return { error: `${id} is a ${m.quantized ? `${m.quantized} quantized` : "GGUF"} build, and its model card names no single original (base_model)` };
    }
    if (depth >= 2) {
      return { error: `${id}: its model card's base_model leads to more builds (${b}), not to the original weights` };
    }
    return original(b, `${how}, whose model card names ${b} as its base`, depth + 1);
  };
  if (engine === "vllm" || engine === "airllm" || engine === "mlx") {
    const cfg = readJson(path.join(s.model, "config.json"));
    if (!cfg) {
      return { error: `${s.model} is not a Hugging Face model folder (no config.json)` };
    }
    // An MLX conversion (mlx-community's 4-bit builds) says so in "quantization".
    const qc = cfg.quantization_config ?? cfg.quantization;
    if (!qc) {
      return { repo: null, dir: s.model, how: "the served weights" };
    }
    const q = qc.quant_method ?? (cfg.quantization ? `MLX ${qc.bits ?? 4}-bit` : "quantized");
    const b = cardBaseModel(readText(path.join(s.model, "README.md"))) ?? (s.source && ID.test(s.source) ? (await original(s.source, "recorded")).repo : null);
    if (!b) {
      return { error: `${name} is a ${q} checkpoint and its model card names no original (base_model), so the BF16 weights to train on are unknown` };
    }
    return original(b, `the ${q} checkpoint's model card (base_model)`);
  }
  if (s.source && ID.test(s.source)) {
    return original(s.source, "recorded when the model was chosen");
  }
  if (engine === "ollama") {
    const key = ollamaKey(s.model);
    if (OLLAMA_SOURCES[key]) {
      return { repo: OLLAMA_SOURCES[key], how: `Ollama's ${key} is a build of it` };
    }
    const hf = /^(?:hf\.co|huggingface\.co)\/([\w.-]+\/[\w.-]+?)(?::[\w.-]+)?$/i.exec(String(s.model).trim());
    if (hf) {
      return original(hf[1], `Ollama's ${s.model} is the GGUF build ${hf[1]}`);
    }
    return { error: `Ollama's ${s.model} is not one CrowdCode™ knows the original weights of (it knows the catalog's models, and hf.co/ORG/REPO builds whose model card names their base)` };
  }
  // llama.cpp: a GGUF file.
  const cat = catalogFromGgufName(s.model);
  if (cat) {
    return { repo: cat.id, how: `${name} is a GGUF build of the catalog's ${shortName(cat.id)}` };
  }
  return { error: `${name} is a GGUF file CrowdCode™ cannot trace to its original weights (not a catalog model by name, and no source recorded: choose it with ccode models use ORG/NAME --engine llama.cpp, which records it)` };
}

/**
 * The weights to train on for server `s`: { dir, repo, how } when they are here, or
 * { dir: null, repo, how } (to download), or { error }.
 */
export async function trainingWeights(s, { info = null, modelsDir = null, env = process.env, servers = [], home = os.homedir() } = {}) {
  const src = await sourceRepoOf(s, { info });
  if (src.error) {
    return src;
  }
  if (src.dir) {
    return { dir: src.dir, repo: s.source ?? null, how: src.how };
  }
  return { dir: findLocalWeights(src.repo, { modelsDir, env, servers, home }), repo: src.repo, how: src.how };
}
