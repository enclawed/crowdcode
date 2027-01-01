// `ccode models`: the open models CrowdCode™ can run, scored for this computer,
// and how to get and switch to one. Also the model picker behind /model in a
// session (cli.mjs), which switches models without leaving the conversation.
//
//   ccode models                  the list, best for this hardware first
//   ccode models search QUERY     any model on Hugging Face, scored the same way
//   ccode models info ID          one model in detail
//   ccode models download ID      download it (resumable, checksum-verified)
//   ccode models use ID|FOLDER    make it the coding model (or --media); downloads if needed
//
// Downloads go through Enclawed's egress guard (the policy's allowed hosts).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { CATALOG, ENGINE_NAMES, archFromConfig, catalogEntry, kvBytesPerToken, parserFor, scoreModel, shortName, TRAIN_TIER_SHORT, vllmArgsFor } from "./catalog.mjs";
import { gateNetwork, hostsGated, loadPolicy } from "./engine.mjs";
import { describeHardware, detectHardware, diskFreeGb, nvidiaSmi } from "./hardware.mjs";
import { HF_HOSTS, hfDownload, hfFiles, hfFindGguf, hfModel, hfSearch, quantOf } from "./hf.mjs";
import { writeFileAtomic } from "./lifecycle.mjs";
import { AIRLLM_PYTHON, configDirOf, loadServers, MLX_PYTHON } from "./servers.mjs";
import { allowHosts, findModels, findVllm } from "./setup.mjs";
import { ensurePrivateDir, stateDirOf, stateDirReal } from "./state.mjs";

/** Where models are downloaded: config.json "modelsDir", else ~/models. */
/** " (Q4_K_M on the CPU, 254k context)" from a plan, with only the parts it has ("" when none). */
export function planDetail(s) {
  const parts = [s?.how, s?.ctx ? `${Math.round(s.ctx / 1024)}k context` : null].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

export function modelsDirOf(env = process.env) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(configDirOf(env), "config.json"), "utf8"));
    if (typeof c.modelsDir === "string") {
      return path.resolve(c.modelsDir.replace(/^~(?=$|\/)/, os.homedir()));
    }
  } catch {
    // no config
  }
  return path.join(os.homedir(), "models");
}

/** A program on PATH (or one of `extra` paths), or null. */
export function which(name, extra = []) {
  for (const p of [...extra, ...String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, name))]) {
    try {
      if (fs.statSync(p).isFile()) {
        return p;
      }
    } catch {
      // not there
    }
  }
  return null;
}

/** llama-server inside a release `ccode install llama.cpp` unpacked (its folder layout varies). */
function llamaInstalled(home) {
  const cur = path.join(home, ".local", "share", "crowdcode", "runtimes", "llama.cpp", "current");
  const out = [];
  try {
    for (const e of fs.readdirSync(cur, { recursive: true })) {
      if (path.basename(String(e)) === "llama-server") {
        out.push(path.join(cur, String(e)));
      }
    }
  } catch {
    // not installed
  }
  return out;
}

/** The runtimes installed here: { vllm, "llama.cpp", ollama, airllm, mlx (Apple silicon) } (a path, true for a running Ollama, or null). */
export async function detectEngines(env = process.env) {
  const home = os.homedir();
  // CROWDCODE_NO_OLLAMA_PROBE: never ask an Ollama on this computer (someone else's, say) anything.
  const ollamaUp = env.CROWDCODE_NO_OLLAMA_PROBE ? false : await fetch("http://127.0.0.1:11434/api/version", { signal: AbortSignal.timeout(800) })
    .then((r) => r.ok)
    .catch(() => false);
  return {
    vllm: loadServers(env).find((s) => s.engine === "vllm" && s.kind === "local")?.bin ?? findVllm()[0] ?? null,
    "llama.cpp": which("llama-server", [path.join(home, ".local", "share", "crowdcode", "runtimes", "llama.cpp", "current", "llama-server"), ...llamaInstalled(home), path.join(home, "llama.cpp", "build", "bin", "llama-server"), path.join(home, ".local", "bin", "llama-server")]),
    ollama: which("ollama") ?? (ollamaUp ? true : null),
    airllm: [loadServers(env).find((s) => s.engine === "airllm" && s.kind === "local")?.bin, AIRLLM_PYTHON(home)].find((p) => p && fs.existsSync(p)) ?? null,
    // MLX (Apple silicon, or a server set up with it): the training environment's mlx_lm.server.
    ...(mlxHere(env) ? { mlx: fs.existsSync(path.join(path.dirname(MLX_PYTHON(home)), "mlx_lm.server")) ? MLX_PYTHON(home) : null } : {}),
  };
}

/** Whether MLX is a runtime here: Apple silicon, or a server already set up with it. */
export function mlxHere(env = process.env, { platform = process.platform, arch = process.arch } = {}) {
  return (platform === "darwin" && arch === "arm64") || loadServers(env).some((s) => s.engine === "mlx" && s.kind === "local");
}

/** A downloaded model folder as a catalog-like entry (architecture from its config.json). */
export function localModel(dir) {
  if (/\.gguf$/i.test(dir)) {
    // A GGUF file (llama.cpp): its size in parameters from the file and the quantization in its name.
    const q = /(q\d_k_[ms]|q\d_0|q\d_k|mxfp4|f16|bf16)/i.exec(path.basename(dir))?.[1]?.toUpperCase() ?? "Q4_K_M";
    const bytes = fs.statSync(dir).size;
    const per = { Q8_0: 1.06, F16: 2, BF16: 2, MXFP4: 0.56 }[q] ?? 0.6;
    const known = catalogEntry(path.basename(path.dirname(dir)).replace(/-GGUF$/i, ""));
    return { ...(known ?? {}), id: known?.id ?? path.basename(dir, ".gguf"), params: known?.params ?? bytes / per / 1e9, quantized: q, source: "gguf", dir, role: known?.role ?? "coder" };
  }
  let config = null;
  try {
    config = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  } catch {
    return null;
  }
  const bytes = fs.readdirSync(dir).filter((f) => f.endsWith(".safetensors")).reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0);
  const known = catalogEntry(path.basename(dir));
  const quant = config.quantization_config?.quant_method ?? null;
  // Size in parameters: from the catalog, else from the file size at its precision.
  const params = known?.params ?? (bytes ? bytes / (quant ? 0.6e9 : 2e9) : null);
  const arch = archFromConfig(config, params);
  return { ...(known ?? {}), ...arch, id: known?.id ?? path.basename(dir), params, quantized: quant, dir, parser: known?.parser ?? parserFor(arch.modelType, path.basename(dir)), vllmArgs: known?.vllmArgs ?? vllmArgsFor(arch.modelType, path.basename(dir)) ?? undefined, role: known?.role ?? (/(vision|omni|vl)/i.test(path.basename(dir)) ? "media" : "coder"), source: "local" };
}

/** Every model folder found here: the usual places, the models folder and the configured servers'. */
export function localModels(env = process.env) {
  const dirs = new Set(findModels());
  const md = modelsDirOf(env);
  try {
    for (const n of fs.readdirSync(md)) {
      if (fs.existsSync(path.join(md, n, "config.json"))) {
        dirs.add(path.join(md, n));
      }
    }
  } catch {
    // none yet
  }
  for (const s of loadServers(env)) {
    if (s.kind === "local" && fs.existsSync(path.join(s.model, "config.json"))) {
      dirs.add(s.model);
    }
  }
  for (const s of loadServers(env)) {
    if (s.kind === "local" && s.engine === "llama.cpp" && fs.existsSync(s.model)) {
      dirs.add(s.model);
    }
  }
  return [...dirs].map(localModel).filter(Boolean);
}

const pad = (s, n) => {
  const t = String(s ?? "");
  return t.length > n ? `${t.slice(0, n - 1)}…` : t.padEnd(n);
};
const bar = (score) => (score == null ? "  ?  " : `${"■".repeat(Math.round(score / 20))}${"□".repeat(5 - Math.round(score / 20))}`);
/** Speed as people read it: "~25 tok/s", or "~40 s/tok" for the slow ones (AirLLM, CPUs). */
export const speedText = (tokS) => (tokS == null ? "?" : tokS >= 1 ? `~${Math.round(tokS)} tok/s` : `~${Math.round(1 / tokS)} s/tok`);
const gb = (x) => (x == null ? "?" : `${x < 10 ? x.toFixed(1) : Math.round(x)} GB`);

/** One row of a model listing. */
export function row(m, s, { inUse = false, have = false, n = null } = {}) {
  const mark = inUse ? "●" : have ? "✓" : " ";
  const size = m.active && m.active < m.params ? `${Math.round(m.params)}B/${m.active.toFixed(1)}B` : m.params ? `${m.params < 10 ? m.params.toFixed(1) : Math.round(m.params)}B` : "?";
  const how = s.how ? `${ENGINE_NAMES[s.engine] ?? ""} ${s.how.replace(/ \(.*\)$/, "")}${s.where === "cpu" ? "" : ""}` : "";
  const fit = s.score === 0 || s.score == null ? pad(s.verdict, 49) : `${pad(how, 23)} ${pad(gb(s.weightsGb), 6)} ${pad(`${Math.round(s.ctx / 1024)}k`, 5)} ${pad(speedText(s.tokS), 11)}`;
  const reads = m.reads?.length && m.role !== "media" ? `reads ${m.reads.join(", ")}; ` : "";
  return `${n != null ? `${String(n).padStart(3)} ` : ""}${mark} ${bar(s.score)} ${String(s.score ?? "?").padStart(3)}  ${pad(shortName(m.id), 38)} ${pad(size, 9)} ${fit} ${s.trainable ? "trains here" : "           "}  ${pad(`${reads}${m.note ?? (m.license ? `license ${m.license}` : "")}`, 44)}`;
}

export const HEADER = (numbered = false) => `${numbered ? "    " : ""}  score       model                                  params    runs best on            size   ctx   speed`;

/** The list for this hardware: [{ m, s, have, inUse }], best first within each role. */
export async function rankedModels({ env = process.env, hw = null, current = null, engines = null } = {}) {
  hw ??= await detectHardware();
  engines ??= await detectEngines(env);
  const local = localModels(env);
  const seen = new Set();
  const out = [];
  for (const m of [...local, ...CATALOG]) {
    const key = shortName(m.id);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const have = local.find((l) => shortName(l.id) === key);
    const mm = have ? { ...m, ...have } : m;
    out.push({ m: mm, s: scoreModel(mm, forRole(hw, env, mm.role), { engines, trainHw: hw }), have: Boolean(have), inUse: Boolean(current && (current.has(key) || current.has(have?.dir))) });
  }
  const roleOrder = { coder: 0, general: 1, media: 2 };
  out.sort((a, b) => (roleOrder[a.m.role] ?? 1) - (roleOrder[b.m.role] ?? 1) || (b.s.score ?? -1) - (a.s.score ?? -1));
  return { hw, engines, list: out };
}

const memGb = (v) => {
  const m = /^(\d+(?:\.\d+)?)\s*([GMK]?)/i.exec(String(v ?? ""));
  return m ? Number(m[1]) * ({ G: 1, M: 1 / 1024, K: 1 / 1024 ** 2 }[m[2].toUpperCase()] ?? 1 / 1024 ** 3) : 0;
};

/**
 * GPU memory CrowdCode™'s other local servers take (the media model's while choosing a
 * coding model, and the reverse), as configured: what a new model must fit beside.
 */
export function reservedGb(env, role) {
  let total = 0;
  for (const s of loadServers(env).filter((x) => x.kind === "local" && x.role !== (role === "media" ? "media" : "coder"))) {
    if (s.engine === "ollama") {
      continue; // Ollama loads and unloads on demand
    }
    if (s.engine === "airllm") {
      total += 3; // one layer at a time, and its cache
      continue;
    }
    let m = null;
    try {
      m = localModel(s.model);
    } catch {
      m = null; // its files are gone: it takes nothing
    }
    if (!m?.params) {
      continue;
    }
    const bytes = s.engine === "llama.cpp" ? 0.6 : s.env.QUANTIZE === "fp8" ? 1 : m.quantized ? 0.56 : 2;
    total += m.params * bytes + (s.env.KV_CACHE ? memGb(s.env.KV_CACHE) : 4) + 1.5;
  }
  return total;
}

/** The hardware as one role's model sees it: the other role's memory taken off the largest GPU. */
export function forRole(hw, env, role) {
  const r = reservedGb(env, role);
  if (!r || !hw.gpus.length) {
    return hw;
  }
  const gpus = hw.gpus.map((g) => ({ ...g }));
  const big = gpus.reduce((a, b) => (b.totalGb > a.totalGb ? b : a));
  big.totalGb = Math.max(0, big.totalGb - r);
  return { ...hw, gpus };
}

/**
 * Make sure Enclawed's policy lets CrowdCode™ reach `hosts` (asking before adding them
 * when the policy lists hosts), then install Enclawed's egress guard for this command.
 * Returns the guard's remover (or null when hosts are not limited).
 */
export async function ensureHostsAllowed(hosts, label, { configDir, ask, stdout }) {
  const layered = await loadPolicy({ flavor: "open", configDir });
  const missing = hostsGated(layered.policy) ? hosts.filter((h) => !layered.policy.allowedHosts.has(h)) : [];
  if (missing.length) {
    stdout.write(`Enclawed's policy lists the computers CrowdCode™ may reach, and ${label} is not on it.\n`);
    if (!(await ask(`Add ${label} (${missing.join(", ")}) to your policy? [y/N] `))) {
      throw new Error(`${label} is not allowed by your Enclawed policy`);
    }
    allowHosts(configDir, missing);
    return gateNetwork((await loadPolicy({ flavor: "open", configDir })).policy);
  }
  return gateNetwork(layered.policy);
}

const ensureHfAllowed = ({ configDir, ask, stdout }) => ensureHostsAllowed(HF_HOSTS, "Hugging Face", { configDir, ask, stdout });

export function asker(stdin, stdout, yes) {
  return async (q, def = false) => {
    if (yes) {
      return true;
    }
    // No terminal and not run from a page (which answers Yes/No with buttons): no.
    if (!stdin.isTTY && !process.env.CROWDCODE_FROM_PAGE) {
      return false;
    }
    const rl = readline.createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) });
    const a = await new Promise((r) => rl.question(q, r));
    rl.close();
    return a.trim() === "" ? def : /^y(es)?$/i.test(a.trim());
  };
}

/**
 * Get model `m` for `engine` at precision `how`: a model folder (vLLM), a GGUF file
 * (llama.cpp), or an Ollama name (Ollama pulls it itself when CrowdCode™ starts it).
 * Returns { model, repo }.
 */
export async function fetchFor(m, engine, how, { env = process.env, stdout = process.stdout, to = null, signal = null } = {}) {
  if (engine === "ollama") {
    if (m.ollama && !/^(Q8_0)$/.test(how)) {
      return { model: m.ollama, repo: null };
    }
    const g = await hfFindGguf(m.id, quantOf(how), { env });
    if (!g) {
      throw new Error(`no ${quantOf(how)} GGUF build of ${m.id} found on Hugging Face for Ollama`);
    }
    return { model: `hf.co/${g.repo}:${quantOf(how)}`, repo: g.repo };
  }
  if (engine === "llama.cpp") {
    const quant = quantOf(how);
    const g = await hfFindGguf(m.id, quant, { env });
    if (!g) {
      throw new Error(`no ${quant} GGUF build of ${m.id} found on Hugging Face (ccode models search ${shortName(m.id)} GGUF)`);
    }
    const dest = to ?? path.join(modelsDirOf(env), shortName(g.repo));
    // A model that sees or hears (a media model, or a coder that reads pictures): its projector too.
    const sees = m.role === "media" || (m.reads ?? []).length > 0;
    await download(g.repo, { env, stdout, to: dest, signal, files: sees && g.mmproj ? [...g.files, g.mmproj] : g.files });
    return { model: path.join(dest, g.files[0].path), repo: g.repo };
  }
  const repo = /^AWQ/.test(how ?? "") && m.awq ? m.awq : m.id;
  return { model: await download(repo, { env, stdout, to, signal }), repo };
}

/** Download a Hugging Face model (or `files` of it) with a progress line; returns its folder. */
export async function download(id, { env = process.env, stdout = process.stdout, to = null, signal = null, files: only = null } = {}) {
  const dest = to ?? path.join(modelsDirOf(env), shortName(id));
  const files = only ?? (await hfFiles(id, { env }));
  const total = files.reduce((s, f) => s + f.size, 0);
  const have = files.reduce((s, f) => {
    const p = path.join(dest, f.path);
    return s + (fs.existsSync(p) && fs.statSync(p).size === f.size ? f.size : fs.existsSync(`${p}.part`) ? fs.statSync(`${p}.part`).size : 0);
  }, 0);
  const free = diskFreeGb(dest);
  if (free != null && (total - have) / 1e9 > free - 2) {
    throw new Error(`${id} needs ${gb((total - have) / 1e9)} more and ${dest} has ${gb(free)} free`);
  }
  const tty = Boolean(stdout.isTTY);
  stdout.write(`downloading ${id} (${gb(total / 1e9)}${have ? `, ${gb(have / 1e9)} already here` : ""}) to ${dest}\n`);
  let last = 0;
  await hfDownload(id, dest, {
    env,
    signal,
    files: only,
    onProgress: ({ done, total: t, rate, retry, wait, reason }) => {
      if (retry) {
        stdout.write(`${tty ? "\r\x1b[2K" : ""}  the connection dropped (${reason}); resuming in ${Math.round(wait / 1000)} s (try ${retry + 1})\n`);
        return;
      }
      if (!tty && Date.now() - last < 15_000) {
        return;
      }
      last = Date.now();
      const left = rate > 0 ? (t - done) / rate : null;
      const line = `  ${Math.floor((100 * done) / t)}%  ${gb(done / 1e9)} of ${gb(t / 1e9)}  ${(rate / 1e6).toFixed(0)} MB/s${left != null ? `  ${left > 90 ? `${Math.round(left / 60)} min` : `${Math.round(left)} s`} left` : ""}`;
      stdout.write(tty ? `\r\x1b[2K${line}` : `${line}\n`);
    },
  });
  if (tty) {
    stdout.write("\r\x1b[2K");
  }
  stdout.write(`downloaded: ${dest}\n`);
  return dest;
}

/**
 * Make `dir` (a model folder) the model of `role` in config.json, with how it should
 * run here (FP8 when BF16 leaves too little room, the tool-call parser, extra args).
 */
export function useModel(dir, { env = process.env, role = "coder", score = null, entry = null, engine = "vllm", hw = null, bin = null } = {}) {
  const configDir = configDirOf(env);
  const file = path.join(configDir, "config.json");
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    cfg = {};
  }
  cfg.servers ??= [];
  let s = cfg.servers.find((x) => (x.role ?? "coder") === role && !x.url && !x.ssh);
  if (!s) {
    s = { name: role === "media" || role === "voice" ? role : "coder", ...(role === "media" || role === "voice" ? { role } : {}) };
    cfg.servers.push(s);
  }
  const prev = s.model;
  configureServer(s, dir, { role, score, entry, engine, hw, bin });
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(cfg, null, 2)}\n`, 0o600);
  return { file, previous: prev ?? null, server: s };
}

/**
 * Set server entry `s` (config.json's form) to run `model` with `engine`, as the score
 * says it fits here: the port, context, cache size, quantization, tool-call parser and
 * the model family's extra arguments. Settings of another runtime are dropped.
 */
export function configureServer(s, model, { role = "coder", score = null, entry = null, engine = "vllm", hw = null, bin = null } = {}) {
  s.model = model;
  // The Hugging Face repo it comes from: what fine-tuning trains on when the model runs as a GGUF build (train-source.mjs).
  if (typeof entry?.id === "string" && /^[\w.-]+\/[\w.-]+$/.test(entry.id)) {
    s.source = entry.id;
  } else {
    delete s.source;
  }
  const ctx = score?.ctx ? Math.max(4096, Math.min(score.ctx, entry?.ctx ?? score.ctx) - (Math.min(score.ctx, entry?.ctx ?? score.ctx) % 1024)) : null;
  const sameEngine = (s.engine ?? "vllm") === engine;
  if (!sameEngine) {
    for (const k of ["vllm", "bin", "args", "ctx"]) {
      delete s[k];
    }
    s.env = {};
  }
  s.env ??= {};
  if (bin) {
    if (engine === "vllm") {
      s.vllm = bin;
    } else {
      s.bin = bin;
    }
  }
  if (engine !== "vllm") {
    // llama.cpp, Ollama, AirLLM or MLX: the program, its port and the context; vLLM's settings do not apply.
    s.engine = engine;
    s.port = engine === "ollama" ? 11434 : engine === "airllm" ? (role === "media" ? 8091 : 8090) : engine === "mlx" ? (role === "media" ? 8089 : 8088) : role === "voice" ? 8082 : role === "media" ? 8081 : 8080;
    if (ctx) {
      s.ctx = ctx;
    }
    return s;
  }
  delete s.engine;
  s.port = role === "media" ? 8001 : 8000;
  if (score?.how?.startsWith("FP8")) {
    s.env.QUANTIZE = "fp8";
  } else {
    delete s.env.QUANTIZE;
  }
  // The family's tool-call parser; none known: CrowdCode™'s text tool calls.
  s.env.TOOL_PARSER = entry?.parser ?? "none";
  if (role === "media") {
    s.env.LORA = "0";
  }
  // Context sized to what fits (the score's estimate), never above the model's own; the
  // cache sized for it (robust where vLLM cannot measure free memory, as under WSL).
  if (ctx) {
    s.env.MAX_MODEL_LEN = String(ctx);
    const kv = (kvBytesPerToken({ layers: 64, kvHeads: 8, headDim: 128, ...(entry ?? {}) }) * ctx) / 2 ** 30;
    // Hybrid Mamba models (Nemotron) also keep each conversation's Mamba state there: room for it.
    s.env.KV_CACHE = `${Math.ceil(kv * 1.1 + 0.5 + (entry?.attnLayers ? 1 : 0))}G`;
    delete s.env.GPU_UTIL;
    if (hw?.gpus?.length && score?.weightsGb) {
      const total = Math.max(...hw.gpus.map((g) => g.totalGb));
      s.env.GPU_UTIL = String(Math.min(0.95, Math.ceil(((score.weightsGb + kv * 1.1 + 4) / total) * 100) / 100));
    }
  }
  const extra = entry?.vllmArgs ?? [];
  // The previous model's own settings go; the person's own extra options stay.
  let args = s.args ?? [];
  for (const known of [...new Set(CATALOG.map((m) => m.vllmArgs).filter(Boolean)), ...[["--trust-remote-code", "--mamba-ssm-cache-dtype", "float32"]]]) {
    args = withoutRun(args, known);
  }
  s.args = [...args, ...extra];
  if (!s.args.length) {
    delete s.args;
  }
  return s;
}

/** `args` without each run of `seq` in it (in order, as written). */
function withoutRun(args, seq) {
  const out = [];
  for (let i = 0; i < args.length; ) {
    if (seq.length && seq.every((x, j) => args[i + j] === x)) {
      i += seq.length;
    } else {
      out.push(args[i++]);
    }
  }
  return out;
}

/**
 * Resolve what the person named (a number from the last listing, a Hugging Face id,
 * a catalog name, or a folder) to { m (entry), dir (if downloaded) }.
 */
export async function resolveChoice(name, { env = process.env, list = null } = {}) {
  if (/^\d+$/.test(name) && list) {
    const it = list[Number(name) - 1];
    if (!it) {
      throw new Error(`no model number ${name}`);
    }
    return { m: it.m, dir: it.m.dir ?? null };
  }
  if (fs.existsSync(path.join(path.resolve(name.replace(/^~(?=$|\/)/, os.homedir())), "config.json"))) {
    const m = localModel(path.resolve(name.replace(/^~(?=$|\/)/, os.homedir())));
    return { m, dir: m.dir };
  }
  const local = localModels(env).find((l) => shortName(l.id) === shortName(name) || l.id === name);
  if (local) {
    return { m: local, dir: local.dir };
  }
  const known = catalogEntry(name) ?? CATALOG.find((m) => shortName(m.id).toLowerCase() === name.toLowerCase());
  if (known) {
    return { m: known, dir: null };
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(name)) {
    const stateDir = stateDirReal(env);
    return { m: await hfModel(name, { env, cacheDir: path.join(stateDir, "models-cache") }), dir: null };
  }
  throw new Error(`no model "${name}": give a number from the list, a Hugging Face id (org/name), or a folder`);
}

export async function modelsCommand(rest, o, { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  const sub = rest[0] ?? "list";
  const configDir = configDirOf(env);
  const ask = asker(stdin, stdout, o.yes);
  let ungate = null;
  try {
    if (sub === "list") {
      const current = new Set(loadServers(env).filter((s) => s.kind === "local").map((s) => path.basename(s.model)));
      const { hw, engines, list } = await rankedModels({ env, current });
      stdout.write(`this computer: ${describeHardware(hw)}\nruntimes: ${Object.entries(engines).map(([k, v]) => `${ENGINE_NAMES[k]} ${v ? "✓" : "–"}`).join("  ")}\n\n${HEADER()}\n`);
      let role = null;
      for (const { m, s, have, inUse } of list) {
        if (!o.all && !have && (s.score ?? 0) === 0) {
          continue;
        }
        if (m.role !== role) {
          role = m.role;
          stdout.write(`${role === "coder" ? "coding models" : role === "media" ? "for pictures, audio and video" : "general and reasoning models"}\n`);
        }
        stdout.write(`${row(m, s, { inUse, have })}\n`);
      }
      stdout.write(`\n● in use  ✓ downloaded   score: how usable it is on this computer (fit, context left, speed)\n${o.all ? "" : "models that won't run here are hidden (--all shows them). "}Any other model: ccode models search NAME\nSwitch: ccode models use NAME (or /model in a session)\n`);
      return 0;
    }
    if (sub === "search" && rest[1]) {
      ungate = await ensureHfAllowed({ env, configDir, ask, stdout });
      const hw = forRole(await detectHardware(), env, "coder");
      const engines = await detectEngines(env);
      const found = await hfSearch(rest.slice(1).join(" "), { env, limit: 20 });
      const cacheDir = path.join(stateDirReal(env), "models-cache");
      const detailed = await Promise.all(found.map((f) => hfModel(f.id, { env, cacheDir }).catch(() => f)));
      stdout.write(`this computer: ${describeHardware(hw)}\n\n${HEADER()}\n`);
      for (const m of detailed) {
        const gguf = /gguf/i.test(m.id) || m.tags?.includes("gguf");
        const mm = gguf ? { ...m, source: "gguf", quantized: null } : m;
        stdout.write(`${row({ ...mm, note: `${m.downloads.toLocaleString("en-US")} downloads${m.license ? `, ${m.license}` : ""}${m.gated ? ", gated" : ""}` }, scoreModel(mm, hw, { engines }))}  ${m.id}\n`);
      }
      stdout.write(`\nuse one: ccode models use ORG/NAME (downloads it first)\n`);
      return 0;
    }
    if (sub === "info" && rest[1]) {
      ungate = await ensureHfAllowed({ env, configDir, ask, stdout });
      const { m, dir } = await resolveChoice(rest[1], { env });
      const full = await detectHardware();
      const hw = forRole(full, env, m.role);
      const engines = await detectEngines(env);
      const s = scoreModel(m, hw, { engines, trainHw: full });
      const per = ["vllm", "llama.cpp", "ollama", "airllm"].map((e) => [e, scoreModel(m, hw, { engines, only: e })]).filter(([, x]) => x.score);
      stdout.write(`${m.id}${dir ? `  (downloaded: ${dir})` : ""}\n  ${m.note ?? ""}\n  ${m.params ? `${m.params.toFixed(1)}B parameters${m.active && m.active < m.params ? ` (${m.active.toFixed(1)}B active per token: mixture of experts)` : ""}` : "size unknown"}; context ${m.ctx ? `${Math.round(m.ctx / 1024)}k` : "?"}; license ${m.license ?? "?"}${m.gated ? " (gated: accept it on huggingface.co, set HF_TOKEN)" : ""}\n`);
      const reserved = reservedGb(env, m.role);
      stdout.write(`  on this computer (${describeHardware(full)}${reserved ? `; ${gb(reserved)} kept for your other model` : ""}): ${s.score ?? "?"}/100, ${s.verdict}${s.how ? `; best with ${ENGINE_NAMES[s.engine]} ${s.how}, ${gb(s.weightsGb)} of weights, ${Math.round(s.ctx / 1024)}k context, ${speedText(s.tokS)}` : ""}${s.trainable ? `; CrowdCode™ can fine-tune it here (${TRAIN_TIER_SHORT[s.trainTier] ?? s.trainTier})` : ""}\n`);
      for (const [e, x] of per) {
        stdout.write(`    ${pad(ENGINE_NAMES[e], 10)} ${String(x.score).padStart(3)}  ${x.how}, ${Math.round(x.ctx / 1024)}k context, ${speedText(x.tokS)}${engines[e] ? "" : "  (not installed)"}\n`);
      }
      stdout.write(`${s.notes.map((x) => `  - ${x}\n`).join("")}  tools: ${m.parser ? `native (${m.parser})` : "text tool calls"}\n  https://huggingface.co/${m.id}${m.ollama ? `  ·  ollama.com/library/${m.ollama.split(":")[0]}` : ""}\n`);
      return 0;
    }
    if ((sub === "download" || sub === "use") && rest[1]) {
      const media = Boolean(o.media);
      const r = await getAndUse(rest[1], { env, stdout, ask, configDir, media, engine: o.engine ?? null, to: o.to ? path.resolve(o.to) : null, apply: sub === "use", onGate: (u) => (ungate = u) });
      if (!r) {
        return 1;
      }
      if (sub === "use") {
        stdout.write(`${shortName(r.m.id)} is now the ${media ? "media" : "coding"} model, on ${ENGINE_NAMES[r.engine]}${planDetail(r.s)}.\nIt starts with your next CrowdCode™ session; in a running one, type /model ${shortName(r.m.id)}\n`);
      }
      return 0;
    }
  } catch (err) {
    stderr.write(`crowdcode: ${err.message}\n`);
    return 1;
  } finally {
    ungate?.();
  }
  stderr.write("usage: ccode models [--all] | search QUERY | info ID | download ID [--engine E] [--to DIR] | use ID|FOLDER [--engine vllm|llama.cpp|ollama|airllm|mlx] [--media] [--yes]\n");
  return 2;
}

/**
 * Resolve, score, fetch (download or name) and, with `apply`, configure a model:
 * shared by `ccode models download|use` and `/model`. Returns { m, s, engine, model,
 * config } or null when the person declined.
 */
export async function getAndUse(name, { env = process.env, stdout = process.stdout, ask, configDir = configDirOf(env), media = false, engine = null, to = null, apply = true, list = null, onGate = null, signal = null, hardware = null, runtimes = null }) {
  const { m, dir } = await resolveChoice(name, { env, list });
  const role = media ? "media" : "coder";
  const hw = forRole(hardware ?? (await detectHardware()), env, role);
  const engines = { ...(runtimes ?? (await detectEngines(env))) };
  if (engine && !["vllm", "llama.cpp", "ollama", "airllm", "mlx"].includes(engine)) {
    throw new Error("--engine must be vllm, llama.cpp, ollama, airllm or mlx");
  }
  if (engine === "mlx" && !mlxHere(env) && hw?.accelerator !== "apple") {
    throw new Error("MLX runs on Apple silicon (Macs with M-series chips)");
  }
  const local = dir ? localModel(dir) : null;
  let s = scoreModel(local ?? m, hw, { engines, only: engine ?? (local?.source === "gguf" ? "llama.cpp" : local ? "vllm" : null) });
  if (!engine && local && local.source !== "gguf" && !s.score) {
    // A downloaded model too big for vLLM here: AirLLM runs the same folder, layer by layer.
    const air = scoreModel(local, hw, { engines, only: "airllm" });
    s = air.score ? air : s;
  }
  const use = engine ?? s.engine ?? "vllm";
  if (!s.score) {
    stdout.write(`${shortName(m.id)} won't run well on this computer${engine ? ` with ${ENGINE_NAMES[engine]}` : ""}: ${s.notes.join("; ") || s.verdict}\n`);
    if (!(await ask("Continue anyway? [y/N] "))) {
      return null;
    }
  }
  if (!engines[use] && runtimes) {
    // The caller's list may be older than a runtime installed since (an earlier choice in the same menu).
    Object.assign(engines, await detectEngines(env));
  }
  if (use === "llama.cpp" && typeof engines[use] === "string" && hw?.accelerator === "nvidia") {
    const { vulkanBuild } = await import("./install-runtime.mjs");
    if (vulkanBuild(engines[use]) && (await ask("The llama.cpp installed here is the Vulkan build, which does not run on this NVIDIA GPU well (on a DGX Spark not at all). Install the CUDA build? [Y/n] ", true))) {
      engines[use] = await installRuntime(use, { env, stdout, ask, configDir });
      if (runtimes) {
        runtimes[use] = engines[use];
      }
    }
  }
  if (!engines[use]) {
    if (use === "ollama") {
      const { OLLAMA_INSTALL } = await import("./install-runtime.mjs");
      stdout.write(`Ollama is not installed here. Install it (${OLLAMA_INSTALL}), or choose another runtime with --engine.\n`);
      return null;
    }
    if (!(await ask(`${ENGINE_NAMES[use]} is not installed here. Install it now, in CrowdCode™'s own folder? [y/N] `))) {
      stdout.write(`install it later with: ccode install ${use}\n`);
      return null;
    }
    engines[use] = await installRuntime(use, { env, stdout, ask, configDir });
    if (runtimes) {
      runtimes[use] = engines[use];
    }
  }
  let model = dir;
  if (!model || (use === "ollama" && !local)) {
    const needs = use === "ollama" ? null : s.weightsGb;
    if (use !== "ollama" || !m.ollama) {
      const ungate = await ensureHfAllowed({ env, configDir, ask, stdout });
      onGate?.(ungate);
    }
    if (needs && apply && !(await ask(`${shortName(m.id)} is not downloaded. Download it for ${ENGINE_NAMES[use]} (${s.how}, about ${gb(needs)})? [y/N] `))) {
      return null;
    }
    model = (await fetchFor(m, use, s.how, { env, stdout, to, signal })).model;
  } else if (use === "ollama" && local) {
    model = m.ollama ?? model;
  }
  let config = null;
  if (apply) {
    config = useModel(model, { env, role, score: s, entry: m, engine: use, hw, bin: typeof engines[use] === "string" ? engines[use] : null });
  }
  return { m, s, engine: use, model, config };
}

/** `ccode install vllm|llama.cpp|airllm`: the runtime in CrowdCode™'s own folder; returns its program. */
export async function installRuntime(what, { env = process.env, stdout = process.stdout, ask, configDir = configDirOf(env) }) {
  const ir = await import("./install-runtime.mjs");
  if (what === "vllm" || what === "airllm") {
    const label = what === "vllm" ? "vLLM" : "AirLLM";
    // pip downloads by itself (not CrowdCode™'s fetch): Enclawed's host rule is checked for its hosts.
    const layered = await loadPolicy({ flavor: "open", configDir });
    const { hostAllowed } = await import("./engine.mjs");
    const denied = ir.PIP_HOSTS.filter((h) => !hostAllowed(layered.policy, h));
    if (denied.length) {
      if (!(await ask(`Installing ${label} downloads from ${denied.join(", ")}, which your Enclawed policy does not list. Add them? [y/N] `))) {
        throw new Error(`${label}'s downloads are not allowed by your Enclawed policy`);
      }
      allowHosts(configDir, denied);
    }
    // A Python with its headers, for vLLM, when this computer's has none: from GitHub.
    const getPython = async () => {
      const ungate = await ensureHostsAllowed(ir.GITHUB_HOSTS, "GitHub (a Python with its headers, for vLLM)", { configDir, ask, stdout });
      try {
        return await ir.installPython({ stdout });
      } finally {
        ungate?.();
      }
    };
    const bin = what === "vllm" ? await ir.installVllm({ stdout, getPython }) : await ir.installAirllm({ stdout, nvidia: Boolean(which("nvidia-smi")) || nvidiaSmi() !== "nvidia-smi" });
    stdout.write(`${label} installed: ${bin}\n`);
    return bin;
  }
  if (what === "mlx") {
    // MLX's server is the training environment's mlx_lm.server (mlx-lm is installed there on Apple silicon).
    const py = await installRuntime("trainer", { env, stdout, ask, configDir });
    if (!fs.existsSync(path.join(path.dirname(py), "mlx_lm.server"))) {
      throw new Error("the training environment has no MLX (Apple silicon only)");
    }
    return py;
  }
  if (what === "llama.cpp") {
    const ungate = await ensureHostsAllowed(ir.GITHUB_HOSTS, "GitHub (llama.cpp's releases)", { configDir, ask, stdout });
    try {
      const bin = await ir.installLlamaCpp({ stdout, ask: ask ? (q) => ask(`${q} [y/N] `) : null });
      stdout.write(`llama.cpp installed: ${bin}\n`);
      return bin;
    } finally {
      ungate?.();
    }
  }
  if (what === "trainer") {
    // CrowdCode™'s own training environment: its Python and uv from GitHub (checksummed), packages from PyPI and PyTorch's index.
    const layered = await loadPolicy({ flavor: "open", configDir });
    const { hostAllowed } = await import("./engine.mjs");
    const denied = ir.PIP_HOSTS.filter((h) => !hostAllowed(layered.policy, h));
    if (denied.length) {
      if (!(await ask(`The training environment downloads from ${denied.join(", ")}, which your Enclawed policy does not list. Add them? [y/N] `))) {
        throw new Error("the training environment's downloads are not allowed by your Enclawed policy");
      }
      allowHosts(configDir, denied);
    }
    const ungate = await ensureHostsAllowed(ir.GITHUB_HOSTS, "GitHub (a Python and uv, for the training environment)", { configDir, ask, stdout });
    try {
      const r = await ir.installTrainer({ stdout });
      stdout.write(`training environment installed: ${r.python} (PyTorch ${r.check.torch}, ${r.kind}${r.check.gpu ? `, ${r.check.gpu}` : ""})\n`);
      return r.python;
    } finally {
      ungate?.();
    }
  }
  if (what === "ollama") {
    throw new Error(`Ollama installs system-wide: ${ir.OLLAMA_INSTALL}`);
  }
  throw new Error("usage: ccode install vllm | llama.cpp | airllm | ollama | trainer");
}
