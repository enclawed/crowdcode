// Model weights: digests of the pinned Hugging Face base and of each LoRA
// adapter (for the run receipt), and whether the served model can be
// fine-tuned incrementally. Incremental fine-tuning needs: the original
// Hugging Face weights (safetensors, unquantized) as the served base, so
// every adapter is trained against exactly the weights it runs on; vLLM
// serving that base with LoRA adapters loaded at runtime; and a license that
// allows derivatives. A GGUF model under Ollama or llama.cpp is not a base
// adapters can be trained against.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { digestOf } from "./jcs.mjs";

const WEIGHT_FILE = /\.safetensors$|^config\.json$|^generation_config\.json$|^tokenizer(_config)?\.json$|^tokenizer\.model$|^vocab\.json$|^merges\.txt$|^special_tokens_map\.json$/;
const ADAPTER_FILE = /^adapter_model\.safetensors$|^adapter_config\.json$/;
/** Licenses that allow fine-tuned derivatives without further terms. */
export const OPEN_LICENSES = new Set(["apache-2.0", "mit", "bsd-3-clause", "bsd-2-clause"]);

function fileSha256(file) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    fs.createReadStream(file, { highWaterMark: 8 << 20 })
      .on("data", (b) => h.update(b))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

function filesOf(dir, re) {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => re.test(n) && fs.statSync(path.join(dir, n)).isFile())
      .sort();
  } catch {
    return [];
  }
}

/** A stat-only key: the digest is reused while no file's size or mtime changed. */
function statKey(dir, names) {
  return digestOf(names.map((n) => {
    const st = fs.statSync(path.join(dir, n));
    return [n, st.size, Math.trunc(st.mtimeMs)];
  }));
}

/** JCS digest of { file name: sha256 } over the files `re` selects. */
async function dirDigest(dir, re) {
  const names = filesOf(dir, re);
  if (names.length === 0) {
    return null;
  }
  const files = {};
  for (const n of names) {
    files[n] = await fileSha256(path.join(dir, n));
  }
  return digestOf({ files });
}

function cacheFile(stateDir) {
  return path.join(stateDir, "weights-digests.json");
}

function readCache(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(stateDir), "utf8"));
  } catch {
    return {};
  }
}

/** The cached base digest, if the weights did not change since it was computed (no hashing). */
export function cachedBaseDigest(stateDir, dir) {
  if (!dir || !fs.existsSync(dir)) {
    return null;
  }
  const real = fs.realpathSync(dir);
  const e = readCache(stateDir)[real];
  return e && e.key === statKey(real, filesOf(real, WEIGHT_FILE)) ? e.sha256 : null;
}

/** Hash the base weights (minutes for tens of GB) and cache the digest. */
export async function computeBaseDigest(stateDir, dir) {
  const real = fs.realpathSync(dir);
  const names = filesOf(real, WEIGHT_FILE);
  const key = statKey(real, names);
  const sha256 = await dirDigest(real, WEIGHT_FILE);
  const cache = readCache(stateDir);
  cache[real] = { key, sha256, at: new Date().toISOString() };
  fs.writeFileSync(cacheFile(stateDir), `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
  return sha256;
}

/** Digest of a LoRA adapter directory (small: computed every run). */
export async function adapterDigest(dir) {
  return dir && fs.existsSync(dir) ? dirDigest(dir, ADAPTER_FILE) : null;
}

/** The model card's `license:` (Hugging Face README front matter), or null. */
export function licenseOf(dir) {
  try {
    const card = fs.readFileSync(path.join(dir, "README.md"), "utf8");
    const fm = /^---\n([\s\S]*?)\n---/.exec(card)?.[1] ?? "";
    return /^license:\s*["']?([\w.-]+)/m.exec(fm)?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/**
 * Can the served model be fine-tuned incrementally? { ok, problems, license }.
 * `server` is detectServer's result.
 */
export function fineTunability(server) {
  const problems = [];
  if (server.kind !== "vllm") {
    problems.push(`served by ${server.kind}: serve the Hugging Face base with vLLM instead (scripts/vllm-serve.sh)`);
    return { ok: false, problems, license: null };
  }
  const dir = server.base?.root;
  if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) {
    problems.push(`the base ${server.base?.id} is not a local weights directory (serve it from a local path: scripts/vllm-serve.sh)`);
    return { ok: false, problems, license: null };
  }
  if (filesOf(dir, /\.safetensors$/).length === 0) {
    problems.push(`${dir} has no safetensors weights`);
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
    if (cfg.quantization_config) {
      problems.push(`the base is quantized (${cfg.quantization_config.quant_method ?? "unknown method"}): serve the unquantized weights adapters are trained against`);
    }
  } catch {
    problems.push(`${dir} has no readable config.json`);
  }
  const license = licenseOf(dir);
  if (!license || !OPEN_LICENSES.has(license)) {
    problems.push(`license ${license ?? "unknown"}: check it allows fine-tuned derivatives`);
  }
  return { ok: problems.length === 0, problems, license };
}
