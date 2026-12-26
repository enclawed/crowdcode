// The steps of setting up a model on this computer, as functions: what the computer has,
// which models suit it, what a choice needs (runtime, download, Enclawed's allowance),
// and each step done with its progress reported and its result checked. Used by
// `ccode setup` in a terminal (setup.mjs) and by the desktop app's page through
// `ccode setup --events` (setup-events.mjs). Nothing here reads a terminal or prints.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENGINE_NAMES, scoreModel, shortName } from "./catalog.mjs";
import { gateNetwork, hostAllowed, hostsGated, loadPolicy } from "./engine.mjs";
import { describeHardware, detectHardware, diskFreeGb, probeNvidiaSmi, saveNvidiaSmi } from "./hardware.mjs";
import { HF_HOSTS, hfDownload, hfFiles, hfFindGguf, quantOf } from "./hf.mjs";
import { claimSession, writeFileAtomic } from "./lifecycle.mjs";
import { loadServers, modelToAsk, servedName, startServers } from "./servers.mjs";
import { ensurePrivateDir, stateDirReal } from "./state.mjs";

export const LOOPBACK = ["127.0.0.1", "::1", "localhost"];
export const OLLAMA_HOSTS = ["registry.ollama.ai"];

/** What this computer has: { hw, text, askSmi } (askSmi: no NVIDIA GPU seen where one may be: ask for nvidia-smi). */
export async function detectComputer({ detect = () => detectHardware(), platform = process.platform } = {}) {
  const hw = await detect();
  return { hw, text: describeHardware(hw), askSmi: platform !== "darwin" && !["nvidia", "amd", "apple"].includes(hw.accelerator) };
}

/**
 * A path to nvidia-smi the person gave: tried, and kept when it reports a GPU.
 * Returns { ok, file, names } or { ok: false, file, reason }.
 */
export async function trySmiPath(given, { env = process.env, probe = probeNvidiaSmi, exists = fs.existsSync, home = os.homedir() } = {}) {
  const g = String(given ?? "").trim();
  if (!g) {
    return { ok: false, file: null, reason: "no path given" };
  }
  const file = g === "~" || g.startsWith("~/") ? path.join(home, g.slice(2)) : path.resolve(g);
  if (!exists(file)) {
    return { ok: false, file, reason: `there is no ${file}` };
  }
  const names = await probe(file);
  if (!names) {
    return { ok: false, file, reason: `${file} did not report a GPU` };
  }
  saveNvidiaSmi(file, env);
  return { ok: true, file, names };
}

/** What a second (media) model must read when the coding model reads `coderReads` itself. */
export const mediaMissing = (coderReads) => ["image", "audio", "video"].filter((k) => !(coderReads ?? []).includes(k));

/** A score in plain words: "Excellent here: ~120 tok/s, 32k context". */
export function scoreWords(s) {
  if (!s?.score) {
    return s?.verdict ? `${s.verdict[0].toUpperCase()}${s.verdict.slice(1)}` : "Unknown";
  }
  const speed = s.tokS == null ? "" : s.tokS >= 1 ? `about ${Math.round(s.tokS)} words a second` : `about ${Math.round(1 / s.tokS)} seconds a word`;
  return `${s.verdict[0].toUpperCase()}${s.verdict.slice(1)} here${speed ? `: ${speed}` : ""}${s.ctx ? `, remembers ${Math.round(s.ctx / 1024)}k tokens` : ""}${s.where === "cpu" ? " (on the processor, slowly)" : ""}`;
}

/** Whether CrowdCode™ can install `engine` here by itself (no administrator rights). */
export function canInstall(engine, { platform = process.platform } = {}) {
  if (engine === "ollama") {
    return false; // installs system-wide
  }
  if (engine === "llama.cpp") {
    return platform === "linux" || platform === "darwin";
  }
  return platform === "linux"; // vLLM, AirLLM: Linux (and WSL) with an NVIDIA GPU
}

/**
 * The best way to run `m` here that CrowdCode™ can get going by itself: the score with a
 * runtime installed or installable. `engine`: one asked for.
 */
export function bestScore(m, hw, { engines, engine = null, platform = process.platform } = {}) {
  if (engine) {
    return scoreModel(m, hw, { engines, only: engine });
  }
  const s = scoreModel(m, hw, { engines });
  if (s.engine && !engines[s.engine] && !canInstall(s.engine, { platform })) {
    const alts = ["llama.cpp", "vllm"].filter((e) => engines[e] || canInstall(e, { platform })).map((e) => scoreModel(m, hw, { engines, only: e })).filter((x) => x.score);
    alts.sort((a, b) => b.score - a.score);
    return alts[0] ?? { ...s, blocked: `${ENGINE_NAMES[s.engine]} is not installed, and CrowdCode™ cannot install it on this computer` };
  }
  return s;
}

/** A model for the page: what the person sees and chooses from. */
export function modelView(m, s, { have = false, engines = {}, hw = null, platform = process.platform } = {}) {
  const runtimes = hw
    ? ["llama.cpp", "vllm", "ollama", "airllm"]
        .map((e) => [e, scoreModel(m, hw, { engines, only: e })])
        .filter(([e, x]) => x.score && (engines[e] || canInstall(e, { platform })))
        .map(([e, x]) => ({ engine: e, name: ENGINE_NAMES[e], score: x.score, how: x.how, installed: Boolean(engines[e]) }))
    : [];
  return {
    id: m.id,
    name: shortName(m.id),
    params: m.params ?? null,
    sizeGb: s.weightsGb ?? null,
    score: s.score ?? null,
    words: scoreWords(s),
    reads: m.role === "media" ? [] : (m.reads ?? []),
    engine: s.engine ?? null,
    runtime: s.engine ? ENGINE_NAMES[s.engine] : null,
    runtimeInstalled: Boolean(s.engine && engines[s.engine]),
    how: s.how ?? null,
    have,
    note: m.note ?? null,
    gated: Boolean(m.gated),
    blocked: s.blocked ?? null,
    runtimes,
  };
}

/**
 * The models for `role` ("coder" or "media") that suit this computer, best first, the
 * recommended one first: [modelView]. `rankedModels` from models-command.mjs.
 */
export async function modelChoices({ env = process.env, hw, engines, role = "coder", limit = 9, rankedModels, platform = process.platform }) {
  const { list } = await rankedModels({ env, hw, engines });
  const mine = list.filter((x) => (role === "coder" ? x.m.role !== "media" : x.m.role === "media"));
  const out = [];
  for (const x of mine) {
    const s = x.have ? x.s : bestScore(x.m, hw, { engines, platform });
    if (!x.have && (s.score ?? 0) < 40) {
      continue;
    }
    out.push(modelView(x.m, s, { have: x.have, engines, hw, platform }));
    if (out.length >= limit) {
      break;
    }
  }
  out.sort((a, b) => Number(Boolean(a.blocked)) - Number(Boolean(b.blocked)) || (b.score ?? 0) - (a.score ?? 0));
  return out;
}

/** The hosts getting model `m` with `engine` reaches: [{ host, why }] grouped as { hosts, reasons }. */
export function hostsNeeded({ engine, installRuntime = false, download = true, ollamaLibrary = false }) {
  const reasons = [];
  if (installRuntime && engine === "llama.cpp") {
    reasons.push({ why: "llama.cpp, from its releases on GitHub", hosts: ["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"] });
  }
  if (installRuntime && (engine === "vllm" || engine === "airllm")) {
    reasons.push({ why: `${ENGINE_NAMES[engine]}, from the Python package index`, hosts: ["pypi.org", "files.pythonhosted.org", "download.pytorch.org"] });
    if (engine === "vllm") {
      reasons.push({ why: "a Python for vLLM, from GitHub (if this computer's has no headers)", hosts: ["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"] });
    }
  }
  if (installRuntime && engine === "trainer") {
    reasons.push({ why: "the training environment (PyTorch and its libraries), from the Python package index", hosts: ["pypi.org", "files.pythonhosted.org", "download.pytorch.org"] });
    reasons.push({ why: "uv and a Python for it, from GitHub", hosts: ["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"] });
  }
  if (download && engine !== "ollama") {
    reasons.push({ why: "the model, from Hugging Face", hosts: HF_HOSTS });
  }
  if (engine === "ollama") {
    reasons.push({ why: ollamaLibrary ? "the model, from Ollama's library" : "the model, from Hugging Face through Ollama", hosts: [...OLLAMA_HOSTS, ...(ollamaLibrary ? [] : HF_HOSTS)] });
  }
  const hosts = [...new Set(reasons.flatMap((r) => r.hosts))];
  return { hosts, reasons };
}

/**
 * The hosts of `hosts` Enclawed's policy does not let CrowdCode™ reach: { gated, missing }.
 * A policy that lists no hosts limits none (nothing to allow).
 */
export async function policyMissing(hosts, { configDir }) {
  const layered = await loadPolicy({ flavor: "open", configDir });
  const gated = hostsGated(layered.policy);
  return { gated, missing: gated ? hosts.filter((h) => !hostAllowed(layered.policy, h)) : [], source: layered.source };
}

/** Enclawed's egress guard for this process, as the policy now says (null when it limits nothing). */
export async function gateForDownloads({ configDir }) {
  return gateNetwork((await loadPolicy({ flavor: "open", configDir })).policy);
}

/** Check after allowing: every host of `hosts` is allowed now. Throws otherwise. */
export async function checkAllowed(hosts, { configDir }) {
  const { missing } = await policyMissing(hosts, { configDir });
  if (missing.length) {
    throw new Error(`Enclawed's policy still does not allow ${missing.join(", ")}`);
  }
}

const runFile = (cmd, args, ms = 60_000) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: ms, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}` }));
  });

/**
 * The check that a runtime really works: its program is there and runs. Returns its version
 * line; throws with the reason otherwise.
 */
export async function runtimeVersion(engine, bin, { run = runFile } = {}) {
  if (engine === "ollama" && bin === true) {
    return "running";
  }
  if (typeof bin !== "string" || !bin) {
    throw new Error(`${ENGINE_NAMES[engine] ?? engine} is not installed`);
  }
  if (path.isAbsolute(bin) && !fs.existsSync(bin)) {
    throw new Error(`${ENGINE_NAMES[engine]}'s program ${bin} is missing`);
  }
  const args = engine === "airllm" ? ["-c", "import airllm; print('AirLLM', getattr(airllm, '__version__', 'installed'))"] : ["--version"];
  const r = await run(bin, args, engine === "vllm" || engine === "airllm" ? 180_000 : 60_000);
  const line = r.out.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!r.ok) {
    throw new Error(`${ENGINE_NAMES[engine]} does not run: ${line.slice(-3).join(" ").slice(0, 400) || "no output"}`);
  }
  const v = line.find((l) => /version|^\d+\.\d+|AirLLM/i.test(l)) ?? line[line.length - 1] ?? "runs";
  return v.slice(0, 120);
}

/**
 * The files getting `m` for `engine` at `how` takes: { repo, files, dest, model } (model: the
 * folder, GGUF file or Ollama name the server is given). Ollama's library names download
 * nothing here (Ollama pulls them when the server starts): files is [].
 */
export async function downloadPlan(m, engine, how, { env = process.env, modelsDir, fetchImpl } = {}) {
  if (engine === "ollama") {
    if (m.ollama && how !== "Q8_0") {
      return { repo: null, files: [], dest: null, model: m.ollama };
    }
    const g = await hfFindGguf(m.id, quantOf(how), { env, fetchImpl });
    if (!g) {
      throw new Error(`no ${quantOf(how)} build of ${m.id} for Ollama was found on Hugging Face`);
    }
    return { repo: g.repo, files: [], dest: null, model: `hf.co/${g.repo}:${quantOf(how)}` };
  }
  if (engine === "llama.cpp") {
    const quant = quantOf(how);
    const g = await hfFindGguf(m.id, quant, { env, fetchImpl });
    if (!g) {
      throw new Error(`no ${quant} build of ${m.id} for llama.cpp was found on Hugging Face; choose another model`);
    }
    const dest = path.join(modelsDir, shortName(g.repo));
    // A model that sees or hears: its projector (mmproj) too, which llama.cpp needs for pictures and sound.
    const sees = m.role === "media" || (m.reads ?? []).length > 0;
    return { repo: g.repo, files: sees && g.mmproj ? [...g.files, g.mmproj] : g.files, dest, model: path.join(dest, g.files[0].path) };
  }
  const repo = /^AWQ/.test(how ?? "") && m.awq ? m.awq : m.id;
  const dest = path.join(modelsDir, shortName(repo));
  return { repo, files: await hfFiles(repo, { env, fetchImpl }), dest, model: dest };
}

/** Bytes of `files` already in `dest` (complete files, and the parts of unfinished ones). */
export function bytesHere(dest, files) {
  return files.reduce((s, f) => {
    const p = path.join(dest, f.path);
    try {
      const st = fs.statSync(p);
      if (st.size === f.size) {
        return s + f.size;
      }
    } catch {
      // not complete
    }
    try {
      return s + Math.min(f.size, fs.statSync(`${p}.part`).size);
    } catch {
      return s;
    }
  }, 0);
}

/**
 * Download plan `plan` (downloadPlan): resumable (what is here is kept), with the disk's room
 * checked first. onProgress({ done, total, rate, file, retry?, wait? }).
 */
export async function downloadFiles(plan, { env = process.env, onProgress = null, signal = null, fetchImpl, download = hfDownload, diskFree = diskFreeGb } = {}) {
  if (!plan.files.length) {
    return { bytes: 0 };
  }
  const total = plan.files.reduce((s, f) => s + f.size, 0);
  const have = bytesHere(plan.dest, plan.files);
  fs.mkdirSync(plan.dest, { recursive: true });
  const free = diskFree(plan.dest);
  if (free != null && total > have && (total - have) / 1e9 > free - 2) {
    throw new Error(`the model needs ${((total - have) / 1e9).toFixed(1)} GB more, and the disk at ${plan.dest} has ${free.toFixed(1)} GB free (CrowdCode™ keeps 2 GB spare). Free some space, then try again.`);
  }
  await download(plan.repo, plan.dest, { env, signal, files: plan.files, onProgress, ...(fetchImpl ? { fetchImpl } : {}) });
  return { bytes: total, resumedFrom: have };
}

/**
 * The check that a download is complete and intact: every file there, its size right, and
 * its SHA-256 the one Hugging Face lists. onProgress({ done, total, file }). Throws with the
 * file that is wrong (a wrong file is removed, so trying again downloads it afresh).
 */
export async function verifyFiles(plan, { onProgress = null } = {}) {
  const total = plan.files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  let checked = 0;
  let last = 0;
  for (const f of plan.files) {
    const p = path.join(plan.dest, f.path);
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      throw new Error(`${f.path} is missing from the download`);
    }
    if (st.size !== f.size) {
      throw new Error(`${f.path} has ${st.size} of ${f.size} bytes`);
    }
    if (f.sha256) {
      const h = createHash("sha256");
      for await (const chunk of fs.createReadStream(p, { highWaterMark: 1 << 22 })) {
        h.update(chunk);
        done += chunk.length;
        if (Date.now() - last > 400) {
          last = Date.now();
          onProgress?.({ done, total, file: f.path });
        }
      }
      const got = h.digest("hex");
      if (got !== f.sha256) {
        fs.rmSync(p, { force: true });
        throw new Error(`${f.path} does not match its checksum (expected ${f.sha256.slice(0, 12)}…, got ${got.slice(0, 12)}…); it was removed, so trying again downloads it afresh`);
      }
      checked++;
    } else {
      done += f.size;
    }
  }
  onProgress?.({ done: total, total, file: null });
  return { files: plan.files.length, checked };
}

/**
 * The servers list written to config.json (everything else in it kept), then read back the
 * way CrowdCode™ reads it: the check that it was written. Returns the servers as read.
 */
export function writeServersConfig(configDir, servers, { env = process.env } = {}) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = path.join(configDir, "config.json");
  let doc = {};
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    doc = {};
  }
  // The dictation model (role "voice") stays when the coding and media models are chosen again.
  const voice = (doc.servers ?? []).filter((s) => s?.role === "voice" && !servers.some((n) => n.name === s.name));
  doc.servers = [...servers, ...voice];
  writeFileAtomic(file, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  const back = loadServers({ ...env, CROWDCODE_CONFIG_DIR: configDir });
  for (const s of servers) {
    if (!back.some((b) => b.name === s.name)) {
      throw new Error(`${file} was written, but server ${s.name} is not in it when read back`);
    }
  }
  return { file, servers: back };
}

/** The check that config.json names `model` for `role` (read back as CrowdCode™ reads it). */
export function checkConfigured(env, role, model) {
  const s = loadServers(env).find((x) => x.role === role && x.kind === "local");
  const want = path.isAbsolute(String(model)) ? path.resolve(model) : model;
  if (!s || s.model !== want) {
    throw new Error(`config.json does not name ${model} for the ${role === "media" ? "media" : "coding"} model when read back`);
  }
  return s;
}

/**
 * The last check: start the configured model servers named `names`, wait until each answers,
 * ask the coding model a short question and return its reply. The servers are stopped after
 * (CrowdCode™ starts them again with each session). onProgress({ name, seconds, text }).
 */
export async function testModel({ env = process.env, names = null, onProgress = null, prompt = "Reply with one short sentence: are you ready to help with code?", start = startServers, fetchImpl = fetch } = {}) {
  const all = loadServers(env).filter((s) => !names || names.includes(s.name));
  if (!all.length) {
    throw new Error("no model is set up to test");
  }
  const stateDir = stateDirReal(env);
  const sessionDir = claimSession(ensurePrivateDir(path.join(stateDir, "sessions", `setup-check-${process.pid}-${Date.now()}`)));
  const h = start({ servers: all, stateDir, sessionDir, progress: (s, secs) => onProgress?.({ name: s.name, seconds: secs, text: typeof secs === "number" ? `starting ${path.basename(String(s.model))} (${secs} s)` : "" }) });
  try {
    const started = [];
    for (const role of ["coder", "media"]) {
      if (all.some((s) => s.role === role)) {
        started.push(...(await h.ready(role)));
      }
    }
    const coder = all.find((s) => s.role === "coder") ?? all[0];
    let model = modelToAsk(coder);
    if (!model) {
      const r = await fetchImpl(`${coder.baseUrl}/models`, { signal: AbortSignal.timeout(10_000) });
      model = (await r.json())?.data?.[0]?.id ?? servedName(coder);
    }
    onProgress?.({ name: coder.name, text: "asking the model a short question" });
    const r = await fetchImpl(`${coder.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: 60, temperature: 0 }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!r.ok) {
      throw new Error(`the model server answered ${r.status} to a test question: ${(await r.text()).slice(0, 300)}`);
    }
    const j = await r.json();
    const msg = j?.choices?.[0]?.message ?? {};
    const reply = String(msg.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim() || String(msg.reasoning_content ?? "").trim();
    if (!reply) {
      throw new Error("the model answered with nothing");
    }
    return { reply: reply.slice(0, 500), model, started };
  } finally {
    await h.stop({ graceMs: 15_000 }).catch(() => {});
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}
