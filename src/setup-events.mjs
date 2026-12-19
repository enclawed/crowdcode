// `ccode setup --events` and `ccode app-fix ACTION --events`: the setup for the desktop app's
// page. No terminal: it writes one JSON event per line to its output and reads the
// person's answers, one JSON object per line, from its input. The app (installer/
// launcher.mjs) and the session page (src/web/) show the events: each step with its
// progress bar, the questions as buttons and fields, a failure with Retry.
//
// Events (out):  { type: "hello", protocol }
//                { type: "computer", text, gpus, ramGb, accelerator }
//                { type: "question", id, kind, ... }      kind: smi | yesno | model | consent | failed
//                { type: "notice", level, text }
//                { type: "step", id, title, state: "running"|"ok"|"failed", detail?, reason? }
//                { type: "progress", step, done, total, rate, left, file, text }
//                { type: "log", step, text }
//                { type: "done", ok, reply?, model?, text? }
// Answers (in):  { id, value }
//
// Every step is checked before it counts as done: the runtime runs (its version), the
// download is complete and matches its checksums, config.json reads back, and the model
// answers a test question.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { ENGINE_NAMES, catalogEntry, shortName } from "./catalog.mjs";
import { checkFix } from "./fixes.mjs";
import { allowHosts, COMMON_HOSTS } from "./setup.mjs";
import * as core from "./setup-core.mjs";
import { configDirOf, loadServers } from "./servers.mjs";

export const PROTOCOL = 1;

/** Seconds left at `rate` bytes a second, or null. */
const leftOf = (done, total, rate) => (rate > 0 && total > done ? Math.round((total - done) / rate) : null);

/**
 * The answers channel: ask(question) -> the person's answer (its value). Lines that are not
 * JSON, or answer no open question, are ignored.
 */
function channel(stdin, emit) {
  const waiting = new Map();
  let closed = false;
  const rl = readline.createInterface({ input: stdin, terminal: false });
  rl.on("line", (line) => {
    let a;
    try {
      a = JSON.parse(line);
    } catch {
      return;
    }
    const w = waiting.get(a?.id);
    if (w) {
      waiting.delete(a.id);
      w.resolve(a.value);
    }
  });
  rl.on("close", () => {
    closed = true;
    for (const w of waiting.values()) {
      w.reject(Object.assign(new Error("the page went away"), { gone: true }));
    }
    waiting.clear();
  });
  return {
    ask(q) {
      if (closed) {
        return Promise.reject(Object.assign(new Error("the page went away"), { gone: true }));
      }
      return new Promise((resolve, reject) => {
        waiting.set(q.id, { resolve, reject });
        emit({ type: "question", ...q });
      });
    },
    close: () => rl.close(),
  };
}

/**
 * Run the setup (or one fix) for the page. deps (tests): detect, runtimes, rankedModels,
 * resolveChoice, installRuntime, download, start, fetchImpl, platform, search.
 * Resolves to the exit code (0: done and checked).
 */
export async function runSetupEvents({ env = process.env, stdin = process.stdin, stdout = process.stdout, fix = null, deps = {} } = {}) {
  const emit = (ev) => stdout.write(`${JSON.stringify(ev)}\n`);
  const io = channel(stdin, emit);
  const mc = await import("./models-command.mjs");
  const platform = deps.platform ?? process.platform;
  const configDir = configDirOf(env);
  emit({ type: "hello", protocol: PROTOCOL });
  try {
    if (fix) {
      return await runFix(checkFix(fix), { env, emit, io, mc, deps, platform, configDir });
    }
    return await runSetupFlow({ env, emit, io, mc, deps, platform, configDir });
  } catch (err) {
    if (err?.gone) {
      return 130;
    }
    emit({ type: "done", ok: false, text: String(err?.message ?? err) });
    return 1;
  } finally {
    io.close();
  }
}

/** Run `fn` as step `id`: running, then ok (with what its check found) or failed (with the reason). */
async function step(emit, id, title, fn) {
  emit({ type: "step", id, title, state: "running" });
  try {
    const r = await fn();
    const boxed = r && typeof r === "object" && Object.hasOwn(r, "detail");
    emit({ type: "step", id, title, state: "ok", detail: boxed ? String(r.detail) : r == null ? null : String(r) });
    return boxed ? r.value : r;
  } catch (err) {
    if (err?.gone) {
      throw err;
    }
    const reason = plainReason(err);
    emit({ type: "step", id, title, state: "failed", reason });
    throw Object.assign(new Error(reason), { step: id, failed: true });
  }
}

/** An error's message as the page shows it: one paragraph, no command to type. */
function plainReason(err) {
  return String(err?.message ?? err)
    .replace(/;?\s*(then )?run the download again[^.;]*/gi, "")
    .replace(/\s*\(ccode [^)]*\)/g, "")
    .trim()
    .slice(0, 1500);
}

/** Progress reporter for step `id`: { done, total, rate, file, retry, wait } -> progress events. */
function progressOf(emit, id, label) {
  return (p) => {
    if (p.retry) {
      emit({ type: "progress", step: id, text: `The connection dropped (${p.reason}); resuming in ${Math.round(p.wait / 1000)} s` });
      return;
    }
    emit({ type: "progress", step: id, done: p.done, total: p.total, rate: p.rate ?? null, left: leftOf(p.done, p.total, p.rate), file: p.file ?? null, text: label });
  };
}

/** The runtime `engine` installed in CrowdCode™'s own folder; returns its program. */
async function installEngine(engine, { env, emit, deps, configDir, io = null }) {
  if (deps.installRuntime) {
    return deps.installRuntime(engine, { onProgress: progressOf(emit, "runtime", `Downloading ${ENGINE_NAMES[engine]}`), onLog: (t) => emit({ type: "log", step: "runtime", text: t }) });
  }
  const ir = await import("./install-runtime.mjs");
  const out = {
    isTTY: false,
    write: (t) => {
      for (const l of String(t).split("\n")) {
        if (l.trim()) {
          emit({ type: "log", step: "runtime", text: l.trim().slice(0, 300) });
        }
      }
    },
    onStepLine: (l) => emit({ type: "progress", step: "runtime", text: l }),
  };
  const onProgress = progressOf(emit, "runtime", `Downloading ${ENGINE_NAMES[engine]}`);
  if (engine === "llama.cpp") {
    return ir.installLlamaCpp({ stdout: out, onProgress, ask: io ? yesOf(io) : null });
  }
  if (engine === "vllm") {
    return ir.installVllm({ stdout: out, getPython: () => ir.installPython({ stdout: out, onProgress }) });
  }
  if (engine === "airllm") {
    const { nvidiaSmi } = await import("./hardware.mjs");
    const { which } = await import("./models-command.mjs");
    return ir.installAirllm({ stdout: out, nvidia: Boolean(which("nvidia-smi")) || nvidiaSmi() !== "nvidia-smi" });
  }
  throw new Error(`${ENGINE_NAMES[engine] ?? engine} installs system-wide, with administrator rights: CrowdCode™ does not install it. Choose a model that runs with llama.cpp or vLLM.`);
}

/**
 * Ask the person to let CrowdCode™ reach the hosts of `need` ({ hosts, reasons }) that
 * Enclawed's policy does not list yet; allowed hosts are added to their policy and checked.
 * Throws when they decline.
 */
async function consent(need, { emit, io, configDir, id = "policy" }) {
  const { gated, missing } = await core.policyMissing(need.hosts, { configDir });
  if (!gated || !missing.length) {
    return gated ? "Enclawed's policy already allows the computers this needs" : "Enclawed's policy does not limit which computers CrowdCode™ reaches";
  }
  const a = await io.ask({
    id: `consent-${Date.now()}`,
    kind: "consent",
    text: "Enclawed decides which computers CrowdCode™ may connect to. Getting your model going needs these, which your policy does not list yet:",
    reasons: need.reasons.map((r) => ({ why: r.why, hosts: r.hosts.filter((h) => missing.includes(h)) })).filter((r) => r.hosts.length),
    hosts: missing,
    common: COMMON_HOSTS,
  });
  if (!a?.allow) {
    throw new Error(`Not allowed: Enclawed will refuse ${missing.join(", ")}, so the model cannot be downloaded. Choose Retry to be asked again.`);
  }
  allowHosts(configDir, [...missing, ...(a.common ? COMMON_HOSTS : [])]);
  await core.checkAllowed(missing, { configDir });
  emit({ type: "log", step: id, text: `added to ${path.join(configDir, "policy.json")}: ${missing.join(", ")}` });
  return `Allowed: ${missing.length} computer(s) added to your Enclawed policy`;
}

async function runSetupFlow({ env, emit, io, mc, deps, platform, configDir }) {
  const detect = deps.detect ?? (async () => (await import("./hardware.mjs")).detectHardware());
  // 1. This computer.
  let comp = await core.detectComputer({ detect, platform });
  const show = () => emit({ type: "computer", text: comp.text, gpus: comp.hw.gpus.map((g) => ({ name: g.name, totalGb: Math.round(g.totalGb), usedGb: Math.round(g.usedGb ?? 0) })), ramGb: Math.round(comp.hw.ramGb), accelerator: comp.hw.accelerator, askSmi: comp.askSmi });
  show();
  if (comp.askSmi) {
    const hint = fs.existsSync("/usr/lib/wsl/lib/nvidia-smi") ? "/usr/lib/wsl/lib/nvidia-smi" : platform === "win32" ? "C:\\Windows\\System32\\nvidia-smi.exe" : "/usr/bin/nvidia-smi";
    for (let n = 0; ; n++) {
      const a = await io.ask({ id: `smi-${n}`, kind: "smi", text: "No NVIDIA GPU was found. If this computer has one, give the path to nvidia-smi (the program that reports it).", hint });
      if (!a?.path) {
        break;
      }
      const r = await core.trySmiPath(a.path, { env, probe: deps.probe });
      if (!r.ok) {
        emit({ type: "notice", level: "bad", text: `${r.reason}. Try another path, or continue without a GPU.` });
        continue;
      }
      emit({ type: "notice", level: "ok", text: `Found: ${r.names.join(", ")}. CrowdCode™ uses this nvidia-smi from now on.` });
      comp = await core.detectComputer({ detect, platform });
      show();
      break;
    }
  }
  let hw = comp.hw;
  const used = hw.gpus.reduce((a, g) => a + (g.usedGb ?? 0), 0);
  if (hw.gpus.length && !hw.unified && used > 1) {
    const keep = await io.ask({ id: "shared", kind: "yesno", text: `${used.toFixed(0)} GB of GPU memory is in use now. Do other programs use this GPU too (keep room for them)?`, default: true });
    if (keep) {
      hw = { ...hw, gpus: hw.gpus.map((g) => ({ ...g, totalGb: Math.max(0, g.totalGb - g.usedGb - 1) })) };
    }
  }
  const engines = { ...(deps.runtimes ?? (await mc.detectEngines(env))) };
  // 2. Pasted media, asked before any model is listed.
  const wantMedia = Boolean(await io.ask({ id: "media", kind: "yesno", text: "Should CrowdCode™ understand screenshots, photos, voice notes and videos you paste?", default: false }));
  const rankedModels = deps.rankedModels ?? mc.rankedModels;
  const resolveChoice = deps.resolveChoice ?? mc.resolveChoice;

  // 3. The model list; the choice resolved and scored.
  const choose = async (role, n) => {
    let list = await core.modelChoices({ env, hw, engines, role, rankedModels, platform });
    let searched = null;
    for (let k = 0; ; k++) {
      const a = await io.ask({
        id: `model-${role}-${n}-${k}`,
        kind: "model",
        role,
        text: role === "coder" ? "Which coding model?" : "Which model should read what you paste?",
        models: list,
        recommended: list.find((x) => !x.blocked)?.id ?? null,
        searched,
        wantMedia,
        optional: role === "media",
      });
      if (role === "media" && a?.skip) {
        return null;
      }
      if (a?.search) {
        try {
          await consent(core.hostsNeeded({ engine: "vllm", download: true }), { emit, io, configDir, id: "search" });
          const ungate = await core.gateForDownloads({ configDir });
          try {
            const found = await (deps.search ?? searchModels)(String(a.search).slice(0, 100), { env, hw, engines, platform, role });
            list = found.length ? found : list;
            searched = String(a.search).slice(0, 100);
            if (!found.length) {
              emit({ type: "notice", level: "bad", text: `No model on Hugging Face matches "${searched}".` });
            }
          } finally {
            ungate?.();
          }
        } catch (err) {
          emit({ type: "notice", level: "bad", text: plainReason(err) });
        }
        continue;
      }
      const id = String(a?.id ?? "").trim();
      if (!id) {
        emit({ type: "notice", level: "bad", text: "Choose a model from the list, or search for one." });
        continue;
      }
      try {
        const engine = a.engine ? String(a.engine) : null;
        if (engine && !["vllm", "llama.cpp", "ollama", "airllm"].includes(engine)) {
          throw new Error("that runtime is not one CrowdCode™ knows");
        }
        if (/^[\w.-]+\/[\w.-]+$/.test(id) && !catalogEntry(id) && !list.some((x) => x.id === id && x.have)) {
          await consent(core.hostsNeeded({ engine: "vllm", download: true }), { emit, io, configDir, id: "search" });
        }
        const ungate = await core.gateForDownloads({ configDir });
        let r;
        try {
          r = await resolveChoice(id, { env });
        } finally {
          ungate?.();
        }
        const local = r.dir ? mc.localModel(r.dir) : null;
        const hwRole = mc.forRole(hw, env, role);
        let s = core.bestScore(local ?? r.m, hwRole, { engines, engine: engine ?? (local?.source === "gguf" ? "llama.cpp" : local ? "vllm" : null), platform });
        if (!s.score) {
          throw new Error(`${shortName(r.m.id)} will not run well on this computer${engine ? ` with ${ENGINE_NAMES[engine]}` : ""}: ${s.notes?.join("; ") || s.verdict}. Choose another model.`);
        }
        if (s.blocked) {
          throw new Error(s.blocked);
        }
        if (!engines[s.engine] && !core.canInstall(s.engine, { platform })) {
          throw new Error(`${ENGINE_NAMES[s.engine]} is not installed, and CrowdCode™ cannot install it on this computer. Choose another runtime or model.`);
        }
        return { role, m: r.m, dir: r.dir ?? null, local, s, engine: s.engine, hw: hwRole };
      } catch (err) {
        emit({ type: "notice", level: "bad", text: plainReason(err) });
      }
    }
  };

  for (let round = 0; ; round++) {
    const picks = [];
    const coder = await choose("coder", round);
    picks.push(coder);
    if (wantMedia) {
      const missing = core.mediaMissing(coder.m.reads);
      if (missing.length) {
        emit({ type: "notice", level: "info", text: coder.m.reads?.length ? `${shortName(coder.m.id)} reads ${coder.m.reads.join(" and ")} itself. A second model reads the rest (${missing.join(", ")}).` : "A second model reads what you paste (images, sound and video) for the coding model." });
        const media = await choose("media", round);
        if (media) {
          picks.push(media);
        }
      } else {
        emit({ type: "notice", level: "info", text: `${shortName(coder.m.id)} reads images, sound and video itself: no second model needed.` });
      }
    }
    // 4 and 5. Each step done and checked; a failure offers Retry (downloads resume) or another model.
    for (;;) {
      try {
        const r = await installPicks(picks, { env, emit, io, deps, engines, configDir });
        await enclaweder({ emit, io, deps, configDir });
        emit({ type: "done", ok: true, reply: r.reply, model: r.model, text: "Ready: the model answered." });
        return 0;
      } catch (err) {
        if (!err?.failed) {
          throw err;
        }
        const a = await io.ask({ id: `failed-${Date.now()}`, kind: "failed", step: err.step, text: err.message, options: ["retry", "other"] });
        if (a === "retry") {
          continue;
        }
        if (a === "cancel") {
          emit({ type: "done", ok: false, text: "Setup stopped. Nothing else was changed." });
          return 1;
        }
        break; // choose another model
      }
    }
  }
}

/** A yes/no for the page (the terminal setup's yes(question, default)). */
const yesOf = (io) => {
  let n = 0;
  return async (text, dflt = false) => Boolean(await io.ask({ id: `yes-${Date.now()}-${n++}`, kind: "yesno", text: String(text).replace(/\s*\[[yYnN]\/[yYnN]\]\s*$/, ""), default: dflt }));
};

/** Enclawed's hardware key (enclaweder.mjs): found, passed into WSL with a yes, required or not. */
async function enclaweder({ emit, io, deps, configDir }) {
  if (deps.enclaweder === false) {
    return;
  }
  let found = false;
  try {
    const { enclawederStep } = await import("./enclaweder.mjs");
    const { loadFramework } = await import("./enclawed.mjs");
    const say = (t) => String(t).trim() && emit({ type: "notice", level: "info", text: String(t).trim() });
    found = Boolean((await (deps.enclaweder ?? enclawederStep)({ fw: await loadFramework(), yes: yesOf(io), say, configDir }))?.connected);
  } catch (err) {
    if (err?.gone) {
      throw err;
    }
    emit({ type: "notice", level: "info", text: `Enclaweder: not checked (${err.message})` });
  }
  // The second factor, in the page: a passkey (recommended), optionally a FIDO2 security key.
  if (deps.factor === false) {
    return;
  }
  try {
    const { factorStep } = await import("./second-factor.mjs");
    const say = (t) => String(t).trim() && emit({ type: "notice", level: "info", text: String(t).trim() });
    await (deps.factor ?? factorStep)({ enclaweder: found, yes: yesOf(io), say, readCode: async (p) => String((await io.ask({ id: `code-${Date.now()}`, kind: "text", text: String(p).trim() })) ?? "") });
  } catch (err) {
    if (err?.gone) {
      throw err;
    }
    emit({ type: "notice", level: "info", text: `Second factor: not set up (${err.message})` });
  }
}

/** Search Hugging Face, scored for this computer, as the page's model list. */
async function searchModels(query, { env, hw, engines, platform, role }) {
  const { hfSearch, hfModel } = await import("./hf.mjs");
  const { stateDirReal } = await import("./state.mjs");
  const found = await hfSearch(query, { env, limit: 15 });
  const cacheDir = path.join(stateDirReal(env), "models-cache");
  const detailed = await Promise.all(found.map((f) => hfModel(f.id, { env, cacheDir }).catch(() => f)));
  return detailed
    .map((m) => {
      const gguf = /gguf/i.test(m.id) || m.tags?.includes("gguf");
      const mm = { ...(gguf ? { ...m, source: "gguf", quantized: null } : m), role };
      return core.modelView(mm, core.bestScore(mm, hw, { engines, platform }), { engines, hw, platform });
    })
    .filter((x) => !String(x.id).match(/gguf/i));
}

/** The chosen models got going: runtime, download, checks, config, and the test question. */
async function installPicks(picks, { env, emit, io, deps, engines, configDir }) {
  const mc = await import("./models-command.mjs");
  const modelsDir = mc.modelsDirOf(env);
  // What is needed, then one consent for every host it reaches.
  const need = { hosts: [], reasons: [] };
  for (const p of picks) {
    const n = core.hostsNeeded({ engine: p.engine, installRuntime: !engines[p.engine], download: !p.dir, ollamaLibrary: p.engine === "ollama" && Boolean(p.m.ollama) });
    need.hosts.push(...n.hosts);
    need.reasons.push(...n.reasons);
  }
  need.hosts = [...new Set(need.hosts)];
  await step(emit, "policy", "Enclawed's permission to download", () => consent(need, { emit, io, configDir }));
  const ungate = await core.gateForDownloads({ configDir });
  try {
    const servers = [];
    for (const p of picks) {
      const what = p.role === "media" ? "the media model" : "the coding model";
      const rid = p.role === "media" ? "media-" : "";
      // The runtime: installed if missing, then checked: its program runs.
      await step(emit, `${rid}runtime`, `${ENGINE_NAMES[p.engine]}, the program that runs ${what}`, async () => {
        if (!engines[p.engine]) {
          emit({ type: "progress", step: `${rid}runtime`, text: `Installing ${ENGINE_NAMES[p.engine]} in CrowdCode™'s own folder` });
          engines[p.engine] = await installEngine(p.engine, { env, emit, deps, configDir, io });
        }
        const v = await (deps.runtimeVersion ?? core.runtimeVersion)(p.engine, engines[p.engine]);
        return `${ENGINE_NAMES[p.engine]} runs: ${v}`;
      });
      // The download: resumable; then checked against Hugging Face's checksums.
      let plan = null;
      if (p.dir) {
        plan = { repo: null, files: [], dest: path.dirname(p.dir), model: p.local?.source === "gguf" ? p.dir : p.dir };
        if (p.engine === "ollama") {
          plan.model = p.m.ollama ?? p.dir;
        }
        emit({ type: "step", id: `${rid}download`, title: `Downloading ${shortName(p.m.id)}`, state: "ok", detail: `already on this computer: ${p.dir}` });
      } else {
        plan = await step(emit, `${rid}download`, `Downloading ${shortName(p.m.id)}`, async () => {
          const pl = await core.downloadPlan(p.m, p.engine, p.s.how, { env, modelsDir, fetchImpl: deps.fetchImpl });
          if (!pl.files.length) {
            return { value: pl, detail: `${ENGINE_NAMES[p.engine]} downloads ${pl.model} itself when it first starts` };
          }
          const total = pl.files.reduce((s, f) => s + f.size, 0);
          emit({ type: "progress", step: `${rid}download`, done: core.bytesHere(pl.dest, pl.files), total, text: `Downloading ${shortName(pl.repo)}` });
          await core.downloadFiles(pl, { env, onProgress: progressOf(emit, `${rid}download`, `Downloading ${shortName(pl.repo)}`), download: deps.download, fetchImpl: deps.fetchImpl, ...(deps.diskFree ? { diskFree: deps.diskFree } : {}) });
          return { value: pl, detail: `${(total / 1e9).toFixed(2)} GB in ${pl.dest}` };
        });
        if (plan.files.length) {
          await step(emit, `${rid}verify`, "Checking the download", async () => {
            const r = await core.verifyFiles(plan, { onProgress: progressOf(emit, `${rid}verify`, "Checking the download") });
            return `complete: ${r.files} file(s), ${r.checked} checked against Hugging Face's SHA-256`;
          });
        }
      }
      const s = { name: p.role === "media" ? "media" : "coder", ...(p.role === "media" ? { role: "media" } : {}) };
      mc.configureServer(s, plan.model, { role: p.role, score: p.s, entry: p.m, engine: p.engine, hw: p.hw, bin: typeof engines[p.engine] === "string" ? engines[p.engine] : null });
      if (p.role === "media" && p.engine === "vllm") {
        s.args = ["--enforce-eager"];
      }
      servers.push({ s, p, plan });
    }
    // The configuration: written, then read back as a session reads it.
    await step(emit, "config", "Saving the setup", () => {
      const w = core.writeServersConfig(configDir, servers.map((x) => x.s), { env });
      for (const x of servers) {
        core.checkConfigured({ ...env, CROWDCODE_CONFIG_DIR: configDir }, x.p.role, x.plan.model);
      }
      return `saved and read back: ${w.file}`;
    });
    ungate?.();
    // The last check: the model starts, answers, and is stopped again.
    const result = await step(emit, "test", "Starting the model and asking it a question", async () => {
      const r = await core.testModel({ env: { ...env, CROWDCODE_CONFIG_DIR: configDir }, start: deps.start, fetchImpl: deps.fetchImpl, onProgress: (x) => emit({ type: "progress", step: "test", text: x.text ? `${x.text[0].toUpperCase()}${x.text.slice(1)}` : "Starting" }) });
      return { value: r, detail: `Ready: the model answered: "${r.reply}"` };
    });
    return { reply: result.reply, model: shortName(servers[0].p.m.id) };
  } finally {
    ungate?.();
  }
}

/** One fix from the page (an action id with checked arguments): its steps, checked. */
async function runFix(fix, { env, emit, io, deps, configDir }) {
  try {
    if (fix.action === "install-runtime") {
      const engine = fix.args.engine;
      await step(emit, "policy", "Enclawed's permission to download", () => consent(core.hostsNeeded({ engine, installRuntime: true, download: false }), { emit, io, configDir }));
      const ungate = await core.gateForDownloads({ configDir });
      let bin;
      try {
        bin = await step(emit, "runtime", `Installing ${ENGINE_NAMES[engine]}`, () => installEngine(engine, { env, emit, deps, configDir, io }));
      } finally {
        ungate?.();
      }
      const v = await step(emit, "check", `Checking that ${ENGINE_NAMES[engine]} runs`, () => (deps.runtimeVersion ?? core.runtimeVersion)(engine, bin));
      // A configured server of this runtime uses the new program.
      const file = path.join(configDir, "config.json");
      try {
        const doc = JSON.parse(fs.readFileSync(file, "utf8"));
        let changed = false;
        for (const s of doc.servers ?? []) {
          if ((s.engine ?? "vllm") === engine && !s.url && !s.ssh) {
            if (engine === "vllm") {
              s.vllm = bin;
            } else {
              s.bin = bin;
            }
            changed = true;
          }
        }
        if (changed) {
          core.writeServersConfig(configDir, doc.servers, { env });
        }
      } catch {
        // no config yet
      }
      emit({ type: "done", ok: true, text: `${ENGINE_NAMES[engine]} is installed and runs (${v}).` });
      return 0;
    }
    if (fix.action === "servers-stop") {
      const { stopIdleServers } = await import("./servers.mjs");
      const { stateDirReal } = await import("./state.mjs");
      const stopped = await step(emit, "stop", "Stopping the model servers no session uses", async () => {
        const list = await stopIdleServers({ servers: loadServers(env), stateDir: stateDirReal(env) });
        return list.length ? `stopped ${list.join(", ")}` : "none was running unused";
      });
      emit({ type: "done", ok: true, text: String(stopped) });
      return 0;
    }
    if (fix.action === "state-private") {
      const { stateDirOf } = await import("./state.mjs");
      const dir = stateDirOf(env);
      await step(emit, "chmod", "Making the state folder private", () => {
        fs.chmodSync(dir, 0o700);
        if (process.platform !== "win32" && (fs.statSync(dir).mode & 0o077) !== 0) {
          throw new Error(`${dir} is still readable by others`);
        }
        return `${dir}: only you can read it`;
      });
      emit({ type: "done", ok: true, text: "The state folder is private." });
      return 0;
    }
    throw new Error(`${fix.action} opens in the page, not here`);
  } catch (err) {
    if (err?.gone) {
      throw err;
    }
    emit({ type: "done", ok: false, text: err.failed ? err.message : plainReason(err) });
    return 1;
  }
}

/** `ccode setup --status`: the model servers configured and whether each answers now, as JSON. */
export async function setupStatus({ env = process.env } = {}) {
  let servers = [];
  let error = null;
  try {
    servers = loadServers(env);
  } catch (err) {
    error = err.message;
  }
  const out = [];
  for (const s of servers) {
    let up = false;
    try {
      up = (await fetch(`${s.baseUrl}/models`, { signal: AbortSignal.timeout(1200) })).ok;
    } catch {
      up = false;
    }
    const there = s.kind !== "local" || s.engine === "ollama" ? true : s.engine === "llama.cpp" ? fs.existsSync(s.model) : fs.existsSync(path.join(s.model, "config.json"));
    out.push({ name: s.name, role: s.role, kind: s.kind, engine: s.engine ?? null, runtime: s.engine ? ENGINE_NAMES[s.engine] : null, model: s.kind === "url" ? s.baseUrl : s.model, label: s.kind === "url" ? s.baseUrl : s.engine === "ollama" ? s.model : path.basename(String(s.model)).replace(/\.gguf$/i, ""), there, up });
  }
  return { configured: out.length > 0, servers: out, error };
}

