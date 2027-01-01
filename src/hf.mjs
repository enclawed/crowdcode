// Hugging Face Hub: where open models are downloaded from. Search, a model's
// details (size, architecture, license), and downloads that resume and are
// checked against the hub's SHA-256. Every request goes through fetch, which
// Enclawed's egress guard wraps: redirects are followed one hop at a time so
// Enclawed decides each host (the hub redirects to its CDN). A token for gated
// models is read from HF_TOKEN; it is never stored.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { archFromConfig, parserFor, vllmArgsFor } from "./catalog.mjs";

export const HF = "https://huggingface.co";
/** The hosts downloads use (the hub, then its CDN), for Enclawed's allow-list. */
export const HF_HOSTS = ["huggingface.co", "cdn-lfs.huggingface.co", "cdn-lfs-us-1.huggingface.co", "cdn-lfs-eu-1.huggingface.co", "cdn-lfs.hf.co", "cdn-lfs-us-1.hf.co", "cdn-lfs-eu-1.hf.co", "us.aws.cdn.hf.co", "eu.aws.cdn.hf.co", "cas-bridge.xethub.hf.co", "transfer.xethub.hf.co"];

const ID = /^[\w.-]+\/[\w.-]+$/;
/** Files a model needs (safetensors weights, configs, tokenizer); never pickles or code. */
const WANTED = /(\.safetensors|\.json|\.txt|\.model|\.tiktoken|\.jinja|^LICENSE.*|^README\.md|^merges\.txt|^vocab\.json)$/i;
const SKIP = /(^|\/)(original|onnx|openvino|coreml|gguf|metal)\//i;

const headers = (env) => (env.HF_TOKEN ? { authorization: `Bearer ${env.HF_TOKEN}` } : {});

/** fetch, following redirects one hop at a time (each hop decided by Enclawed's guard). */
export async function fetchHops(url, init = {}, { fetchImpl = fetch, hops = 8 } = {}) {
  let u = url;
  for (let i = 0; i <= hops; i++) {
    const r = await fetchImpl(u, { ...init, redirect: "manual" });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      const next = new URL(r.headers.get("location"), u).href;
      // The token goes to the hub only, never to a CDN.
      if (new URL(next).host !== new URL(u).host && init.headers?.authorization) {
        init = { ...init, headers: { ...init.headers } };
        delete init.headers.authorization;
      }
      await r.body?.cancel?.();
      u = next;
      continue;
    }
    return r;
  }
  throw new Error(`too many redirects for ${url}`);
}

async function getJson(url, { env = process.env, fetchImpl = fetch } = {}) {
  const r = await fetchHops(url, { headers: headers(env), signal: AbortSignal.timeout(20_000) }, { fetchImpl });
  if (r.status === 401 || r.status === 403) {
    throw new Error(`Hugging Face refused (${r.status}): a gated model needs its license accepted on huggingface.co and HF_TOKEN set`);
  }
  if (!r.ok) {
    throw new Error(`Hugging Face: ${r.status} for ${url}`);
  }
  return r.json();
}

/** A hub listing entry as a catalog-like model: { id, params, license, gated, downloads, ... }. */
function fromListing(m) {
  return {
    id: m.id,
    params: m.safetensors?.total ? m.safetensors.total / 1e9 : null,
    license: m.cardData?.license ?? null,
    gated: Boolean(m.gated),
    downloads: m.downloads ?? 0,
    likes: m.likes ?? 0,
    modelType: m.config?.model_type ?? null,
    quantized: m.config?.quantization_config?.quant_method ?? null,
    tags: m.tags ?? [],
    // The model this one was made from (its card's base_model): how a GGUF or quantized build names its original.
    baseModel: m.cardData?.base_model ?? null,
    source: "huggingface",
  };
}

/** Text-generation models matching `query`, most downloaded first. */
export async function hfSearch(query, { limit = 30, env, fetchImpl, pipelineTag = "text-generation" } = {}) {
  // pipelineTag null: every kind (GGUF builds of models that see or hear are filed as
  // any-to-any, audio-text-to-text, ..., not text-generation).
  const q = new URLSearchParams({ search: query, sort: "downloads", limit: String(limit) });
  if (pipelineTag) {
    q.set("pipeline_tag", pipelineTag);
  }
  for (const e of ["safetensors", "config", "downloads", "likes", "gated", "cardData", "tags"]) {
    q.append("expand[]", e);
  }
  const list = await getJson(`${HF}/api/models?${q}`, { env, fetchImpl });
  return list.map(fromListing);
}

/** One model's details, with its architecture from config.json (cached in `cacheDir` for a week). */
export async function hfModel(id, { env = process.env, fetchImpl = fetch, cacheDir = null } = {}) {
  if (!ID.test(id)) {
    throw new Error(`not a Hugging Face model id: ${id} (like Qwen/Qwen2.5-Coder-7B-Instruct)`);
  }
  const cacheFile = cacheDir ? path.join(cacheDir, `${id.replace("/", "--")}.json`) : null;
  if (cacheFile) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (Date.now() - c.at < 7 * 86_400_000) {
        return c.model;
      }
    } catch {
      // not cached
    }
  }
  const q = new URLSearchParams();
  for (const e of ["safetensors", "config", "downloads", "likes", "gated", "cardData", "tags"]) {
    q.append("expand[]", e);
  }
  const info = fromListing(await getJson(`${HF}/api/models/${id}?${q}`, { env, fetchImpl }));
  let config = null;
  try {
    config = await getJson(`${HF}/${id}/resolve/main/config.json`, { env, fetchImpl });
  } catch {
    config = null; // gated, or no config (GGUF-only repos)
  }
  const arch = config ? archFromConfig(config, info.params) : {};
  const model = { ...info, ...arch, quantized: info.quantized ?? arch.quantized ?? null, parser: parserFor(arch.modelType ?? info.modelType, id), vllmArgs: vllmArgsFor(arch.modelType ?? info.modelType, id) ?? undefined };
  if (cacheFile) {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(cacheFile, JSON.stringify({ at: Date.now(), model }), { mode: 0o600 });
  }
  return model;
}

/** The files a download takes: [{ path, size, sha256 }] (weights as safetensors only). */
export async function hfFiles(id, { env, fetchImpl } = {}) {
  const tree = await getJson(`${HF}/api/models/${id}/tree/main?recursive=true`, { env, fetchImpl });
  const files = tree.filter((f) => f.type === "file" && WANTED.test(path.basename(f.path)) && !SKIP.test(f.path)).map((f) => ({ path: f.path, size: f.lfs?.size ?? f.size ?? 0, sha256: f.lfs?.oid ?? null }));
  if (!files.some((f) => f.path.endsWith(".safetensors"))) {
    throw new Error(`${id} has no safetensors weights (vLLM needs them; for GGUF models use Ollama or llama.cpp)`);
  }
  if (!files.some((f) => f.path === "config.json")) {
    throw new Error(`${id} has no config.json`);
  }
  return files;
}

/**
 * Download model `id` into `dest` (resumable: a second run continues where the
 * first stopped; files already complete and matching are skipped). onProgress({ done,
 * total, file, rate }). Returns { dest, bytes }.
 */
export async function hfDownload(id, dest, opts = {}) {
  // A connection that drops or stalls (Wi-Fi, a sleeping laptop, a busy CDN) is not the end:
  // the download resumes where it stopped, a few times, waiting longer each time.
  const waits = opts.retryWaitsMs ?? [2_000, 5_000, 10_000, 20_000, 30_000, 60_000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await hfDownloadOnce(id, dest, opts);
    } catch (err) {
      if (opts.signal?.aborted || !networkError(err) || attempt >= waits.length) {
        throw networkError(err) ? new Error(`downloading ${id} from Hugging Face: the connection failed ${attempt + 1} times (${netReason(err)}); check the internet connection, then run the download again: it resumes where it stopped`) : err;
      }
      opts.onProgress?.({ retry: attempt + 1, wait: waits[attempt], reason: netReason(err) });
      await new Promise((r) => setTimeout(r, waits[attempt]));
    }
  }
}

/** A dropped, refused or stalled connection (worth trying again), not an answer from the server. */
export function networkError(err) {
  const codes = /^(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|UND_ERR_\w+)$/;
  for (let e = err, i = 0; e && i < 5; e = e.cause, i++) {
    if (codes.test(String(e.code ?? "")) || e.name === "TimeoutError" || (e.name === "TypeError" && /^(fetch failed|terminated)$/.test(e.message)) || e.incomplete) {
      return true;
    }
  }
  return false;
}

function netReason(err) {
  for (let e = err, i = 0; e && i < 5; e = e.cause, i++) {
    if (e.code) {
      return e.syscall ? `${e.syscall} ${e.code}` : String(e.code);
    }
  }
  return String(err?.message ?? err);
}

async function hfDownloadOnce(id, dest, { env = process.env, fetchImpl = fetch, onProgress = null, signal = null, files: only = null } = {}) {
  const files = only ?? (await hfFiles(id, { env, fetchImpl }));
  const total = files.reduce((s, f) => s + f.size, 0);
  fs.mkdirSync(dest, { recursive: true });
  let done = 0;
  const t0 = Date.now();
  let sinceStart = 0;
  const report = (file) => onProgress?.({ done, total, file, rate: sinceStart / Math.max(0.5, (Date.now() - t0) / 1000) });
  for (const f of files) {
    const out = path.join(dest, f.path);
    const part = `${out}.part`;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    if (fs.existsSync(out) && fs.statSync(out).size === f.size) {
      done += f.size;
      report(f.path);
      continue;
    }
    let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (have > f.size) {
      fs.rmSync(part);
      have = 0;
    }
    const h = createHash("sha256");
    if (have && f.sha256) {
      for await (const chunk of fs.createReadStream(part)) {
        h.update(chunk);
      }
    }
    done += have;
    const r = await fetchHops(`${HF}/${id}/resolve/main/${f.path.split("/").map(encodeURIComponent).join("/")}`, { headers: { ...headers(env), ...(have ? { range: `bytes=${have}-` } : {}) }, signal }, { fetchImpl });
    if (r.status === 401 || r.status === 403) {
      throw new Error(`Hugging Face refused ${f.path} (${r.status}): accept the model's license on huggingface.co and set HF_TOKEN`);
    }
    if (!(r.ok || r.status === 206)) {
      throw new Error(`downloading ${f.path}: ${r.status}`);
    }
    if (have && r.status !== 206) {
      // The server sent it whole: start over.
      done -= have;
      have = 0;
      fs.rmSync(part, { force: true });
      h.digest();
      return hfDownloadOnce(id, dest, { env, fetchImpl, onProgress, signal, files: only });
    }
    const fd = fs.openSync(part, have ? "a" : "w", 0o644);
    try {
      let last = 0;
      for await (const chunk of r.body) {
        fs.writeSync(fd, chunk);
        h.update(chunk);
        done += chunk.length;
        sinceStart += chunk.length;
        if (Date.now() - last > 500) {
          last = Date.now();
          report(f.path);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    if (fs.statSync(part).size !== f.size) {
      throw Object.assign(new Error(`${f.path}: got ${fs.statSync(part).size} of ${f.size} bytes; run the download again to resume`), { incomplete: true });
    }
    if (f.sha256) {
      const got = h.digest("hex");
      if (got !== f.sha256) {
        fs.rmSync(part, { force: true });
        throw new Error(`${f.path}: checksum mismatch (expected ${f.sha256.slice(0, 12)}…, got ${got.slice(0, 12)}…); removed, download again`);
      }
    }
    fs.renameSync(part, out);
    report(f.path);
  }
  return { dest, bytes: total };
}

/** Who publishes GGUF builds, most trusted first (after the model's own org). */
const GGUF_AUTHORS = ["ggml-org", "unsloth", "bartowski", "lmstudio-community", "Qwen", "mistralai", "google", "microsoft", "TheBloke"];

/**
 * A GGUF build of model `id` at quantization `quant` (Q4_K_M, Q8_0, MXFP4): { repo, files }
 * (several files when the build is split), or null.
 */
/**
 * The GGUF build name in a plan's precision: "Q4_K_M on the CPU" is Q4_K_M, "MXFP4 (native)" is
 * MXFP4; nothing given is Q4_K_M.
 */
export function quantOf(how) {
  return /^(Q\d\w*|MXFP4|IQ\d\w*|F16|BF16)\b/i.exec(String(how ?? "").trim())?.[1] ?? "Q4_K_M";
}

export async function hfFindGguf(id, quant, { env, fetchImpl } = {}) {
  // The precision in a repo's name (NVIDIA's …-BF16) is not part of its GGUF builds' names.
  const name = id.split("/").pop().replace(/-(BF16|FP16|FP8|NVFP4)$/i, "");
  const org = id.split("/")[0];
  // A failure to reach Hugging Face is not "no build": say what failed (network, proxy, refusal).
  let found;
  try {
    found = await hfSearch(`${name} GGUF`, { env, fetchImpl, limit: 30, pipelineTag: null });
  } catch (err) {
    throw new Error(`could not search Hugging Face for a GGUF build of ${id}: ${err?.message ?? err}`);
  }
  let reachError = null;
  const repos = found
    .map((m) => m.id)
    .filter((r) => /gguf/i.test(r) && r.toLowerCase().includes(name.toLowerCase()))
    .sort((a, b) => rank(a) - rank(b));
  function rank(r) {
    const [a, base] = r.split("/");
    // The model itself (NAME-GGUF, or bartowski's org_NAME-GGUF) before others' changed versions of it.
    const exact = [`${name}-GGUF`, `${org}_${name}-GGUF`].some((x) => x.toLowerCase() === base.toLowerCase()) ? 0 : 1000;
    return exact + (a === org ? -1 : GGUF_AUTHORS.includes(a) ? GGUF_AUTHORS.indexOf(a) : 99);
  }
  const want = new RegExp(quant.replace(/_/g, "[_-]?"), "i");
  for (const repo of repos.slice(0, 6)) {
    let tree;
    try {
      tree = await getJson(`${HF}/api/models/${repo}/tree/main?recursive=true`, { env, fetchImpl });
    } catch (err) {
      reachError ??= `${repo}: ${err?.message ?? err}`;
      continue;
    }
    const files = tree
      .filter((f) => f.type === "file" && /\.gguf$/i.test(f.path) && want.test(path.basename(f.path)) && !/mmproj/i.test(f.path))
      .map((f) => ({ path: f.path, size: f.lfs?.size ?? f.size ?? 0, sha256: f.lfs?.oid ?? null }))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (files.length) {
      // One build: a single file, or the parts of one split file (…-00001-of-0000N.gguf).
      const first = files[0].path.replace(/-\d{5}-of-\d{5}\.gguf$/i, "");
      // The projector a model needs to see or hear in llama.cpp (mmproj-…gguf): Q8_0 first, then f16.
      const projectors = tree.filter((f) => f.type === "file" && /mmproj.*\.gguf$/i.test(f.path)).map((f) => ({ path: f.path, size: f.lfs?.size ?? f.size ?? 0, sha256: f.lfs?.oid ?? null }));
      const mmproj = projectors.find((f) => /q8_0/i.test(f.path)) ?? projectors.find((f) => /f16/i.test(f.path)) ?? projectors[0] ?? null;
      return { repo, files: files.filter((f) => f.path.startsWith(first)), mmproj };
    }
  }
  if (reachError) {
    throw new Error(`could not list the GGUF builds of ${id} on Hugging Face (${reachError})`);
  }
  return null;
}
