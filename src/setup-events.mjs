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
import { checkFix, pageMessage, pageText } from "./fixes.mjs";
import { clean } from "./ui.mjs";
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
  // Every word for the page names a button or a menu item, never a command to type (fixes.mjs).
  const words = (t) => (typeof t === "string" ? (pageText(t) ?? "") : t);
  const emit = (ev) => stdout.write(`${JSON.stringify(ev.type === "log" || ev.type === "progress" || ev.type === "computer" ? ev : { ...ev, ...(ev.text ? { text: words(ev.text) } : {}), ...(ev.reason ? { reason: words(ev.reason) } : {}), ...(ev.detail ? { detail: words(ev.detail) } : {}) })}\n`);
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
  const text = String(err?.message ?? err);
  // llama.cpp, Ollama or vLLM out of GPU memory ("Compute error" on a Mac, Metal or CUDA allocation failures).
  if (/Compute error|out of memory|failed to allocate|ggml_metal.*(alloc|buffer)|cudaMalloc|CUDA error: out of memory|insufficient memory|kIOGPUCommandBufferCallbackErrorOutOfMemory/i.test(text)) {
    return "the models do not fit in this computer's GPU memory together (the model server ran out of memory). Choose another model: a smaller coding model, or a smaller model for what you paste (or none).";
  }
  return text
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
  if (engine === "trainer") {
    const t = await ir.installTrainer({ stdout: out });
    return { value: t, detail: `installed for the ${t.kind}` };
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
  // Enclawed's hardware key and the second factor first: they do not depend on any model, and a
  // model that fails to start must not leave this computer unprotected.
  // CROWDCODE_NO_HARDWARE_ROOT (tests): sessions never bind the device, so setup does not look for it either.
  if (deps.enclaweder || !env.CROWDCODE_NO_HARDWARE_ROOT) {
    await enclaweder({ emit, io, deps, configDir });
  }
  // Windows: the programs that share an object with every sandbox, decided before any command runs.
  await sharedPrograms({ env, emit, io, deps, platform });
  const wantMedia = Boolean(await io.ask({ id: "media", kind: "yesno", text: "Should CrowdCode™ understand screenshots, photos, voice notes and videos you paste?", default: false }));

  // 3. The model list; the choice resolved and scored (chooseModel).
  const reserved = { gb: 0 };
  const choose = (role, n) => chooseModel(role, n, { env, emit, io, mc, deps, platform, configDir, hw, engines, wantMedia, reserved });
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
        if (wantMedia && deps.voice !== false) {
          // Dictation and voice notes: a small speech model of its own (Voxtral Mini on llama.cpp), on a yes.
          try {
            const { voiceStep } = await import("./voice-setup.mjs");
            const say = (t) => String(t).trim() && emit({ type: "notice", level: "info", text: String(t).trim() });
            const v = await (deps.voice ?? voiceStep)({ env, yes: yesOf(io), say });
            emit({ type: "notice", level: v.ok ? "ok" : "info", text: v.text });
          } catch (err) {
            if (err?.gone) {
              throw err;
            }
            emit({ type: "notice", level: "info", text: `dictation: not set up (${err.message})` });
          }
        }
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

/**
 * One model chosen in the page (a "model" question: the scored list, a search of Hugging Face, an
 * id), resolved, scored for this computer and checked; `preset` ({ id, engine }): the answer to
 * the first question, given ahead (the Models dialog's click). Returns the pick installPicks takes.
 */
async function chooseModel(role, n, { env, emit, io, mc, deps, platform, configDir, hw: hwAll, engines, wantMedia = false, reserved = { gb: 0 }, preset = null }) {
  const rankedModels = deps.rankedModels ?? mc.rankedModels;
  const resolveChoice = deps.resolveChoice ?? mc.resolveChoice;
  // GPU memory the chosen coding model takes: the media model is chosen for what it leaves.
  const hw = (() => {
    if (role !== "media" || !reserved.gb || !hwAll.gpus.length) {
      return hwAll;
    }
    const gpus = hwAll.gpus.map((g) => ({ ...g }));
    const big = gpus.reduce((a, b) => (b.totalGb > a.totalGb ? b : a));
    big.totalGb = Math.max(0, big.totalGb - reserved.gb);
    return { ...hwAll, gpus };
  })();
  const reservedGb = reserved.gb;
  let list = preset ? null : await core.modelChoices({ env, hw, engines, role, rankedModels, platform });
  let searched = null;
  for (let k = 0; ; k++) {
    if (!list && !(k === 0 && preset)) {
      list = await core.modelChoices({ env, hw, engines, role, rankedModels, platform });
    }
    const a = k === 0 && preset ? preset : await io.ask({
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
          list = found.length ? found : (list ?? []);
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
      if (/^[\w.-]+\/[\w.-]+$/.test(id) && !catalogEntry(id) && !(list ?? []).some((x) => x.id === id && x.have)) {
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
      // A model that will not run here is never taken silently: what it needs against what there is, and a question.
      if (!s.score) {
        const room = hwRole.gpus.length ? `${Math.max(0, ...hwRole.gpus.map((g) => g.totalGb)).toFixed(0)} GB of GPU memory${role === "media" && reservedGb ? " left next to the coding model" : ""}` : `${Math.round(hwRole.ramGb ?? 0)} GB of memory`;
        const yes = await io.ask({ id: `toobig-${role}-${n}-${k}`, kind: "yesno", text: `${shortName(r.m.id)} does not fit this computer (${room}; ${s.notes?.[0] ?? "it needs more"}). It would fail to start or run very slowly. Choose it anyway?`, default: false });
        if (!yes) {
          continue;
        }
      }
      if (role === "coder") {
        reserved.gb = s.where === "gpu" ? (s.weightsGb ?? 0) + Math.min(4, (s.ctx ?? 0) / 8192) + 1 : 0;
      }
      return { role, m: r.m, dir: r.dir ?? null, local, s, engine: s.engine, hw: hwRole };
    } catch (err) {
      emit({ type: "notice", level: "bad", text: plainReason(err) });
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
    await (deps.factor ?? factorStep)({ enclaweder: found, yes: yesOf(io), say, readCode: async (p) => String((await io.ask({ id: `code-${Date.now()}`, kind: "text", secret: /\b(pin|password|passphrase|recovery code|secret)\b/i.test(String(p)), text: String(p).trim() })) ?? "") });
  } catch (err) {
    if (err?.gone) {
      throw err;
    }
    emit({ type: "notice", level: "info", text: `Second factor: not set up (${err.message})` });
  }
}

/**
 * "Windows sandbox: shared programs" (shared-programs.mjs): a card per program (its objects grouped) another program
 * lets every Windows sandbox reach (a "Block" checkbox, Enclawed's blurb, owner, publisher and
 * risk), saved through Enclawed, which asks its second factor in the page when a recorded choice
 * changes. Off Windows nothing is asked. In setup a failure is a notice (the setup goes on: a run
 * asks when it meets an object); from the menu (`menu`) it is the job's failure.
 */
async function sharedPrograms({ env, emit, io, deps, platform, menu = false }) {
  if (deps.shared === false || platform !== "win32") {
    if (menu) {
      throw new Error("The shared programs of the Windows sandbox exist only on Windows.");
    }
    return null;
  }
  const sp = await import("./shared-programs.mjs");
  const fw = deps.fw ?? null;
  const list = async () => (deps.sharedList ? deps.sharedList() : sp.listShared({ fw, platform }));
  let r;
  try {
    r = await list();
  } catch (err) {
    if (err?.gone || menu) {
      throw err;
    }
    emit({ type: "notice", level: "info", text: `Windows sandbox: the shared programs could not be listed (${String(err.message).split("\n")[0]}); a contained command asks when it meets one.` });
    return null;
  }
  if (!r.available) {
    if (menu) {
      throw new Error(`The shared programs' choice is not available: ${r.reason}.`);
    }
    return null;
  }
  if (!r.objects.length) {
    emit({ type: "notice", level: "ok", text: "Windows sandbox: no other program on this PC shares an object with every sandbox." });
    if (menu) {
      emit({ type: "done", ok: true, text: "No other program on this PC shares an object with every Windows sandbox." });
    }
    return { objects: [] };
  }
  for (let round = 0; ; round++) {
    const a = await io.ask({
      id: `shared-${round}-${Date.now()}`,
      kind: "shared-objects",
      text: "Windows sandbox: shared programs",
      intro: "Enclawed runs the agent's commands in a Windows sandbox. These programs on this PC let every sandbox reach one of their objects, which Windows does not stop. Choose what contained commands may not reach.",
      objects: r.objects,
      choices: sp.initialChoices(r.objects),
      factor: r.objects.some((o) => o.choice),
    });
    if (!a || a.skip) {
      emit({ type: "notice", level: "info", text: "Windows sandbox: nothing changed. A contained command asks when it meets a program no one decided on yet." });
      if (menu) {
        emit({ type: "done", ok: true, text: "Nothing was changed." });
      }
      return { objects: r.objects, skipped: true };
    }
    const choices = a.choices && typeof a.choices === "object" ? a.choices : {};
    try {
      const text = await step(emit, `shared-${round}`, "Windows sandbox: saving the choices in Enclawed", async () => {
        const changes = sp.changesOf(r.objects, choices);
        const n = Object.keys(changes).length;
        if (n) {
          if (deps.sharedSave) {
            await deps.sharedSave(r.objects, choices);
          } else {
            await sp.saveShared(r.objects, choices, { env, io: factorIoOf(io, emit), fw, platform });
          }
        }
        const blocked = r.objects.filter((o) => (choices[o.id] ?? o.choice) === "block").length;
        return `${n ? `${n} saved` : "nothing changed"}: ${blocked} blocked, ${r.objects.length - blocked} allowed`;
      });
      if (menu) {
        emit({ type: "done", ok: true, text: `Saved in Enclawed (${text}).` });
      }
      return { objects: r.objects, choices };
    } catch (err) {
      if (err?.gone) {
        throw err;
      }
      // Not saved (Enclawed's second factor not given, say): asked again, as recorded now.
      emit({ type: "notice", level: "bad", text: `Not saved: ${err.message}` });
      try {
        r = await list();
      } catch {
        // the list as it was
      }
    }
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
async function installPicks(picks, { env, emit, io, deps, engines, configDir, keepOthers = false, test = true }) {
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
      // One model changed (the Models dialog): the others set up before (the media model) stay.
      const others = keepOthers ? rawServers(configDir).filter((o) => o?.role !== "voice" && !servers.some((x) => x.s.name === o?.name)) : [];
      const w = core.writeServersConfig(configDir, [...servers.map((x) => x.s), ...others], { env });
      for (const x of servers) {
        core.checkConfigured({ ...env, CROWDCODE_CONFIG_DIR: configDir }, x.p.role, x.plan.model);
      }
      return `saved and read back: ${w.file}`;
    });
    ungate?.();
    if (!test) {
      // A session runs on this server now: it switches to the new model itself (and checks it answers).
      return { reply: null, model: shortName(servers[0].p.m.id), switchInSession: true };
    }
    // The last check: the model starts, answers, and is stopped again.
    const result = await step(emit, "test", "Starting the model and asking it a question", async () => {
      const r = await core.testModel({ env: { ...env, CROWDCODE_CONFIG_DIR: configDir }, ...(keepOthers ? { names: servers.map((x) => x.s.name) } : {}), start: deps.start, fetchImpl: deps.fetchImpl, onProgress: (x) => emit({ type: "progress", step: "test", text: x.text ? `${x.text[0].toUpperCase()}${x.text.slice(1)}` : "Starting" }) });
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
        bin = await step(emit, "runtime", `Installing ${ENGINE_NAMES[engine] ?? "the training environment"}`, () => installEngine(engine, { env, emit, deps, configDir, io }));
      } finally {
        ungate?.();
      }
      const name = ENGINE_NAMES[engine] ?? "the training environment";
      if (engine === "trainer") {
        // Its own check ran in the install (PyTorch loads; the GPU or Metal seen, or a note why not).
        const kind = { cuda: "NVIDIA GPU", rocm: "AMD GPU", mps: "Apple GPU (MLX)", cpu: "processor" }[bin?.kind] ?? bin?.kind ?? "?";
        emit({ type: "done", ok: true, text: `The training environment is installed: PyTorch ${bin?.check?.torch ?? ""} loads and trains on the ${kind}.` });
        return 0;
      }
      const v = await step(emit, "check", `Checking that ${name} runs`, () => (deps.runtimeVersion ?? core.runtimeVersion)(engine, bin));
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
    if (fix.action === "use-model" || fix.action === "choose-model") {
      return await useModel(fix, { env, emit, io, deps, configDir });
    }
    if (MENU_JOBS[fix.action]) {
      return await MENU_JOBS[fix.action](fix.args, { env, emit, io, deps, configDir });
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

/** Whether a model server answers at `baseUrl` now. */
async function answersNow(baseUrl) {
  try {
    return (await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

/** config.json's servers as written (not resolved), or none. */
function rawServers(configDir) {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
    return Array.isArray(doc.servers) ? doc.servers : [];
  } catch {
    return [];
  }
}

/**
 * The Models dialog: one model (the coding model, or the media model) chosen with a click
 * (`use-model`: { id, engine }) or in the list with search (`choose-model`), then got going and
 * checked as in setup; the other models set up stay. A failure offers Retry or another model.
 */
async function useModel(fix, { env, emit, io, deps, configDir }) {
  const mc = await import("./models-command.mjs");
  const platform = deps.platform ?? process.platform;
  const role = fix.args.role ?? "coder";
  const detect = deps.detect ?? (async () => (await import("./hardware.mjs")).detectHardware());
  const comp = await core.detectComputer({ detect, platform });
  emit({ type: "computer", text: comp.text, gpus: comp.hw.gpus.map((g) => ({ name: g.name, totalGb: Math.round(g.totalGb), usedGb: Math.round(g.usedGb ?? 0) })), ramGb: Math.round(comp.hw.ramGb), accelerator: comp.hw.accelerator });
  let hw = comp.hw;
  if (role === "media") {
    // Room next to the coding model already set up.
    const coder = loadServers({ ...env, CROWDCODE_CONFIG_DIR: configDir }).find((x) => x.role === "coder" && x.kind === "local");
    const gb = coder?.weightsGb ?? 0;
    if (gb && hw.gpus.length) {
      hw = { ...hw, gpus: hw.gpus.map((g, i) => (i === 0 ? { ...g, totalGb: Math.max(0, g.totalGb - gb - 1) } : g)) };
    }
  }
  const engines = { ...(deps.runtimes ?? (await mc.detectEngines(env))) };
  let preset = fix.action === "use-model" ? { id: fix.args.id, ...(fix.args.engine ? { engine: fix.args.engine } : {}) } : fix.args.search ? { search: fix.args.search } : null;
  for (let round = 0; ; round++) {
    const pick = await chooseModel(role, round, { env, emit, io, mc, deps, platform, configDir, hw, engines, preset });
    preset = null;
    if (!pick) {
      emit({ type: "done", ok: false, text: "No model was chosen. Nothing was changed." });
      return 1;
    }
    for (;;) {
      try {
        // A session using this model server now switches to the new model itself; the test would ask the old one.
        const name = role === "media" ? "media" : "coder";
        const running = loadServers({ ...env, CROWDCODE_CONFIG_DIR: configDir }).find((x) => x.name === name);
        const busy = running?.baseUrl ? await (deps.answers ?? answersNow)(running.baseUrl) : false;
        const r = await installPicks([pick], { env, emit, io, deps, engines, configDir, keepOthers: true, test: !busy });
        emit({ type: "done", ok: true, reply: r.reply, model: r.model, switchInSession: Boolean(r.switchInSession), text: r.switchInSession ? `${r.model} is downloaded, checked and saved.` : `Ready: ${r.model} answered.` });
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
          emit({ type: "done", ok: false, text: "Stopped. The model in use stays as it was." });
          return 1;
        }
        break; // choose another model
      }
    }
  }
}

/** Lines a core command prints, as the page's events of step `id` (its log, its latest line as progress). */
function lineSink(emit, id) {
  const lines = [];
  let buf = "";
  const push = (raw) => {
    const l = clean(raw.slice(raw.lastIndexOf("\r") + 1)).trimEnd();
    if (!l.trim()) {
      return;
    }
    const t = pageText(l.trim());
    if (!t) {
      return;
    }
    lines.push(t);
    emit({ type: "log", step: id, text: t.slice(0, 400) });
    emit({ type: "progress", step: id, text: t.slice(0, 200) });
  };
  return {
    lines,
    isTTY: false,
    columns: 100,
    write(chunk) {
      buf += String(chunk);
      const parts = buf.split("\n");
      buf = parts.pop();
      parts.forEach(push);
      return true;
    },
    flush() {
      if (buf) {
        push(buf);
        buf = "";
      }
    },
  };
}

/** Commands a sudo step runs without a terminal: the desktop's own password prompt (pkexec), else sudo only if it needs no password. */
async function pageSudo(cmd, args) {
  const { spawn } = await import("node:child_process");
  const { which } = await import("./models-command.mjs");
  const [prog, list] = cmd === "sudo" ? (which("pkexec") ? ["pkexec", args] : ["sudo", ["-n", ...args]]) : [cmd, args];
  return new Promise((resolve) => {
    const c = spawn(prog, list, { stdio: "ignore" });
    c.on("error", () => resolve(127));
    c.on("close", (code) => resolve(code ?? 1));
  });
}

/** Enclawed's second factor outside a session, for the page's jobs: its questions and codes in the page. */
function factorIoOf(io, emit) {
  const say = (t) => String(t).trim() && emit({ type: "notice", level: "info", text: pageMessage(String(t).trim()).text });
  const readCode = async (p) => String((await io.ask({ id: `code-${Date.now()}`, kind: "text", secret: /\b(pin|password|passphrase|recovery code|secret)\b/i.test(String(p)), text: String(p).trim() })) ?? "");
  return { say, readCode, yes: yesOf(io) };
}

/** The menu's other jobs (src/web/dialogs.js, installer/page): each a GUI over the same core function. */
const MENU_JOBS = {
  async enclaweder(_args, { emit, io, deps, configDir }) {
    const { enclawederStep, linuxAccess } = await import("./enclaweder.mjs");
    const { loadFramework } = await import("./enclawed.mjs");
    const { say, yes } = factorIoOf(io, emit);
    const r = await step(emit, "enclaweder", "Enclawed's hardware key (Enclaweder)", async () => {
      const x = await (deps.enclaweder ?? enclawederStep)({ fw: deps.fw ?? (await loadFramework()), yes, say, configDir, deps: { linuxAccess: (o) => linuxAccess({ ...o, run: deps.sudo ?? pageSudo }) } });
      return { value: x, detail: x?.connected ? `connected${x.required ? ", required" : ""}` : "none connected" };
    });
    emit({ type: "done", ok: true, text: r?.connected ? `The Enclaweder is set up${r.required ? " and required" : ""}.` : "No Enclaweder is connected: Enclawed uses software keys." });
    return 0;
  },
  async "factor-add"(args, { env, emit, io, deps }) {
    const { enrollFactor, ensureFidoTools } = await import("./second-factor.mjs");
    const fio = factorIoOf(io, emit);
    const r = await step(emit, "enroll", args.kind === "key" ? "Adding a security key" : "Adding a passkey", async () => {
      const x = await (deps.enroll ?? enrollFactor)(args.kind, { env, label: args.label ?? null, ...fio, fido: (o) => ensureFidoTools({ ...o, run: deps.sudo ?? pageSudo }) });
      if (!x.ok) {
        throw new Error(x.text);
      }
      return x.text;
    });
    emit({ type: "done", ok: true, text: `${String(r)[0].toUpperCase()}${String(r).slice(1)}.` });
    return 0;
  },
  async "factor-scope"(args, { env, emit, io, deps }) {
    const sf = await import("./second-factor.mjs");
    const fio = factorIoOf(io, emit);
    const engine = deps.factorEngine ?? (await sf.factorEngine({ env, io: fio }));
    if (args.on && !sf.describeFactors(await engine.factorStatus()).length) {
      throw new Error("No second factor is enrolled, so nothing could approve it. Add a passkey or a security key first.");
    }
    const lines = await step(emit, "scope", `${args.on ? "Asking" : "No longer asking"} for the second factor: ${sf.SCOPES[args.scope].what}`, async () => {
      const l = await sf.factorCommand([args.on ? "on" : "off", args.scope], { engine, env, io: fio });
      if (/^(left|no second factor)/.test(l[0])) {
        throw new Error(l[0]);
      }
      return l.join(" ");
    });
    emit({ type: "done", ok: true, text: String(lines) });
    return 0;
  },
  async "factor-remove"(args, { env, emit, io, deps }) {
    const sf = await import("./second-factor.mjs");
    const fio = factorIoOf(io, emit);
    const engine = deps.factorEngine ?? (await sf.factorEngine({ env, io: fio }));
    const st = await engine.factorStatus();
    const cred = st.credentials.find((c) => c.id === args.id || c.label === args.id);
    if (!cred) {
      throw new Error(`No factor "${args.id}" is enrolled.`);
    }
    // Removing one loosens protection: Enclawed's second factor first.
    await step(emit, "check", "Enclawed's second factor", () => engine.secondFactor("policy-change", `CrowdCode: remove the second factor ${cred.label ?? cred.id}`, fio).then(() => "given"));
    const text = await step(emit, "remove", `Removing ${cred.label ?? cred.id}`, async () => {
      const l = await sf.factorCommand(["remove", cred.id], { engine, env, io: fio });
      if (!/^removed/.test(l[0])) {
        throw new Error(l[0]);
      }
      return l[0];
    });
    emit({ type: "done", ok: true, text: `${String(text)[0].toUpperCase()}${String(text).slice(1)}.` });
    return 0;
  },
  async "shared-objects"(_args, { env, emit, io, deps }) {
    await sharedPrograms({ env, emit, io, deps, platform: deps.platform ?? process.platform, menu: true });
    return 0;
  },
  async voice(_args, { env, emit, io, deps }) {
    const { voiceStep } = await import("./voice-setup.mjs");
    const { say, yes } = factorIoOf(io, emit);
    const v = await step(emit, "voice", "Dictation: Voxtral Mini on llama.cpp", async () => {
      const x = await (deps.voice ?? voiceStep)({ env, yes, say, offer: false });
      if (!x.ok) {
        throw new Error(x.text);
      }
      return x.text;
    });
    emit({ type: "done", ok: true, text: `${String(v)[0].toUpperCase()}${String(v).slice(1)}.` });
    return 0;
  },
  async bench(_args, { env, emit, deps }) {
    const { benchCommand, benchHistory } = await import("./bench.mjs");
    const { stateDirReal } = await import("./state.mjs");
    const sink = lineSink(emit, "bench");
    let code = 1;
    await step(emit, "bench", "Benchmark: each task runs contained by Enclawed, then hidden checks decide", async () => {
      code = await (deps.bench ?? benchCommand)([], {}, { env, stdout: sink, stderr: sink });
      sink.flush();
      if (code !== 0) {
        throw new Error(sink.lines.at(-1) ?? "the benchmark did not finish");
      }
      return sink.lines.find((l) => /passed \(/.test(l)) ?? "done";
    });
    const last = benchHistory(stateDirReal(env)).at(-1) ?? null;
    emit({ type: "done", ok: true, text: sink.lines.find((l) => /passed \(/.test(l)) ?? "The benchmark finished.", result: last ? { at: last.at, model: last.model, passed: last.passed, runs: last.results.length, weighted: last.weighted, seconds: last.seconds, results: last.results.map((x) => ({ id: x.id, status: x.status, seconds: x.seconds })) } : null });
    return 0;
  },
  async train(args, { env, emit, io, deps }) {
    const { trainCommand } = await import("./finetune.mjs");
    const sink = lineSink(emit, "train");
    const title = args.dryRun ? "The plan: what this round learns, the tier, the time and the memory it takes" : "Fine-tuning: training, then Enclawed's gate decides whether the round is kept";
    await step(emit, "train", title, async () => {
      const code = await (deps.train ?? trainCommand)({ dryRun: Boolean(args.dryRun) }, { env, stdout: sink, stderr: sink, ask: yesOf(io) });
      sink.flush();
      if (code !== 0) {
        throw new Error(sink.lines.at(-1) ?? "the round did not finish");
      }
      return sink.lines.at(-1) ?? "done";
    });
    emit({ type: "done", ok: true, text: sink.lines.at(-1) ?? "Done.", lines: sink.lines.slice(-40) });
    return 0;
  },
};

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

