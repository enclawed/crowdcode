// `ccode doctor`: is everything CrowdCode™ needs in place, and if not, what to do.
// Read-only: it changes nothing, starts nothing, and reaches no other computer
// (it asks configured local servers whether they answer, nothing more).
//
// Each check: ok (✓), a warning (!) that still lets CrowdCode™ run, or a
// problem (✗) to fix. Exit code 1 when there is a problem.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { scoreModel } from "./catalog.mjs";
import { hostAllowed, loadPolicy } from "./engine.mjs";
import { describeHardware, detectHardware, diskFreeGb } from "./hardware.mjs";
import { detectEngines, forRole, localModel, modelsDirOf, which } from "./models-command.mjs";
import { configDirOf, loadServers } from "./servers.mjs";
import { stateDirOf } from "./state.mjs";
import { containmentHint, mobileOf, systemName } from "./platform.mjs";
import { loadVoice, recorderHint, recorders } from "./voice.mjs";
import { describeFactors, loadFactorScopes } from "./second-factor.mjs";

const INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const run = (cmd, args, ms = 8000) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: ms }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}` }));
  });

async function answers(url) {
  try {
    return (await fetch(`${url}/models`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

/** Run every check; returns [{ area, status: "ok"|"warn"|"fail", text, fix? }]. */
export async function checks({ env = process.env, hw = null, engines = null } = {}) {
  const out = [];
  const add = (area, status, text, fix = null) => out.push({ area, status, text, fix });

  // The program.
  const [maj] = process.versions.node.split(".").map(Number);
  const where = mobileOf({ env });
  const nodeHow = where === "android" ? "pkg install nodejs-lts" : where === "ish" ? "use Alpine 3.21 or newer in iSH, then apk add nodejs npm" : "nodejs.org";
  add("program", maj >= 22 ? "ok" : "fail", `Node.js ${process.versions.node} on ${systemName(where)}`, maj >= 22 ? null : `CrowdCode™ needs Node.js 22 or newer (${nodeHow})`);
  if (where) {
    add("models", "ok", where === "ish" ? "on an iPhone or iPad, models run on another computer (ccode setup: SSH or a server address); iSH is too slow for one" : "small models can run on the phone (pkg install llama-cpp or ollama); larger ones on another computer (ccode setup: SSH or a server address)");
  }
  try {
    // The package's own exports hide package.json: find it next to the resolved entry point.
    const req = createRequire(path.join(INSTALL_DIR, "package.json"));
    let d = path.dirname(req.resolve("enclawed/framework"));
    while (!fs.existsSync(path.join(d, "package.json")) || JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")).name !== "enclawed") {
      if (path.dirname(d) === d) {
        throw new Error("not found");
      }
      d = path.dirname(d);
    }
    const v = JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")).version;
    add("program", "ok", `Enclawed ${v} (the engine that decides every action)`);
  } catch {
    add("program", "fail", "the Enclawed engine is missing", "reinstall CrowdCode™: bash scripts/install.sh");
  }
  const ccode = which("ccode");
  add("program", ccode ? "ok" : "warn", ccode ? `ccode command: ${ccode}` : "the ccode command is not on your PATH", ccode ? null : "open a new terminal, or add ~/.local/bin to your PATH (the installer offers to)");
  try {
    const { containment } = await import("enclawed/framework");
    const support = containment.containmentSupport();
    add("program", support.ok ? "ok" : "warn", support.ok ? "Enclawed can run commands contained here" : `Enclawed cannot run commands contained here: ${support.reason}`, support.ok ? null : containmentHint());
  } catch {
    // reported above: the engine is missing
  }

  // Files and folders.
  const stateDir = stateDirOf(env);
  const configDir = configDirOf(env);
  try {
    const st = fs.statSync(stateDir);
    const open = process.platform !== "win32" && (st.mode & 0o077) !== 0;
    add("files", open ? "warn" : "ok", `state folder ${stateDir}${open ? " is readable by others" : ""}`, open ? `chmod 700 ${stateDir}` : null);
  } catch {
    add("files", "ok", `state folder ${stateDir} (created on first use)`);
  }
  for (const [label, dir, need] of [
    ["state", stateDir, 2],
    ["models", modelsDirOf(env), 20],
  ]) {
    const free = diskFreeGb(dir);
    if (free != null) {
      add("files", free < need ? "warn" : "ok", `${label} disk: ${free.toFixed(0)} GB free`, free < need ? `free some space near ${dir}` : null);
    }
  }

  // Configuration and policy.
  let servers = [];
  try {
    servers = loadServers(env);
    add("config", servers.length ? "ok" : "warn", servers.length ? `${servers.length} model server(s) in ${path.join(configDir, "config.json")}` : "no model servers configured", servers.length ? null : "run ccode setup (or have a model server running: CrowdCode™ finds vLLM, llama.cpp and Ollama)");
  } catch (err) {
    add("config", "fail", `config.json is not valid: ${err.message}`, "run ccode setup to write it again");
  }
  let policy = null;
  try {
    const layered = await loadPolicy({ flavor: "open", configDir });
    policy = layered.policy;
    add("config", layered.refused.length ? "warn" : "ok", `Enclawed policy: ${layered.source}${policy.allowedHosts.size ? `, ${policy.allowedHosts.size} allowed host(s)` : ", hosts not limited"}`, layered.refused.length ? `Enclawed refused: ${layered.refused.join("; ")}` : null);
  } catch (err) {
    add("config", "fail", `Enclawed's policy does not load: ${err.message}`, `check ${path.join(configDir, "policy.json")}`);
  }

  // Hardware and runtimes.
  hw ??= await detectHardware();
  add("hardware", hw.gpus.length ? "ok" : "warn", describeHardware(hw), hw.gpus.length ? null : "models run on the CPU: choose a small one (ccode models)");
  if (hw.accelerator === "nvidia") {
    const smi = await run("nvidia-smi", []);
    const cuda = /CUDA Version:\s*([\d.]+)/.exec(smi.out)?.[1];
    add("hardware", "ok", `NVIDIA driver with CUDA ${cuda ?? "?"}`);
  }
  engines ??= await detectEngines(env);
  const names = { vllm: "vLLM", "llama.cpp": "llama.cpp", ollama: "Ollama", airllm: "AirLLM" };
  const used = new Set(servers.filter((s) => s.kind === "local").map((s) => s.engine));
  for (const [k, v] of Object.entries(engines)) {
    const needed = used.has(k);
    const optional = k === "airllm" && !needed; // only for models nothing else can run here
    add("runtimes", v || optional ? "ok" : needed ? "fail" : "warn", v ? `${names[k]}: ${v === true ? "running" : v}` : `${names[k]}: not installed${optional ? " (optional: runs models too big for this computer, slowly; ccode install airllm)" : ""}`, v || optional ? null : `${needed ? "a configured server uses it: " : ""}${k === "ollama" ? "ollama.com" : `ccode install ${k}`}`);
  }

  // Each configured server.
  for (const s of servers) {
    const where = s.kind === "url" ? s.baseUrl : s.kind === "ssh" ? `${s.ssh} (SSH)` : "this computer";
    const up = await answers(s.baseUrl);
    if (s.kind === "local") {
      const missing = s.engine === "vllm" || s.engine === "airllm" ? !fs.existsSync(path.join(s.model, "config.json")) : s.engine === "llama.cpp" ? !fs.existsSync(s.model) : false;
      if (missing) {
        add(`server ${s.name}`, "fail", `${s.model} is not there`, `ccode models use NAME${s.role === "media" ? " --media" : ""} downloads and sets a model`);
        continue;
      }
      if (s.engine === "airllm" && !fs.existsSync(s.bin)) {
        add(`server ${s.name}`, "fail", `AirLLM is not installed (${s.bin} is missing)`, "ccode install airllm");
      }
      if (s.engine === "airllm") {
        add(`server ${s.name}`, "warn", "AirLLM reads the whole model from disk for every token: replies take minutes", "fine for unattended work; for coding live, a model that fits: ccode models");
      }
      if (s.engine === "vllm" && !fs.existsSync(s.bin) && s.bin !== "vllm") {
        add(`server ${s.name}`, "fail", `its vLLM program ${s.bin} is missing`, "ccode install vllm, then ccode setup");
      }
      const m = s.engine === "ollama" ? null : localModel(s.model);
      if (m?.params) {
        const sc = scoreModel(m, forRole(hw, env, s.role), { engines, only: s.engine });
        add(`server ${s.name}`, sc.score >= 40 ? "ok" : sc.score > 0 ? "warn" : "fail", `${path.basename(s.model)} on ${names[s.engine]}: ${sc.score}/100 here (${sc.verdict}${sc.how ? `, ${sc.how}, ${Math.round((sc.ctx ?? 0) / 1024)}k context` : ""})`, sc.score >= 40 ? null : "a model that fits better: ccode models");
      } else {
        add(`server ${s.name}`, "ok", `${s.model} on ${names[s.engine]}`);
      }
      add(`server ${s.name}`, "ok", up ? "answering now" : "not running now (CrowdCode™ starts it when it opens)");
    } else {
      const host = s.kind === "url" ? new URL(s.baseUrl).hostname : s.ssh.split("@").pop();
      if (policy && !hostAllowed(policy, host)) {
        add(`server ${s.name}`, "fail", `${where}: Enclawed's policy does not allow ${host}`, "ccode setup, or add it to allowedHosts in your policy");
      } else if (s.kind === "ssh") {
        const r = await run("ssh", [...s.sshArgs, "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", s.ssh, "true"], 10_000);
        add(`server ${s.name}`, r.ok ? "ok" : "fail", `${where}: ${r.ok ? "SSH key login works" : "SSH key login fails"}`, r.ok ? null : `ssh-copy-id ${s.ssh}`);
      } else {
        add(`server ${s.name}`, up ? "ok" : "warn", `${where}: ${up ? "answering" : "not answering now"}`);
      }
    }
  }

  // Sessions and training left behind.
  const reg = path.join(stateDir, "servers");
  try {
    for (const f of fs.readdirSync(reg).filter((n) => n.endsWith(".json"))) {
      const rec = JSON.parse(fs.readFileSync(path.join(reg, f), "utf8"));
      let alive = false;
      try {
        process.kill(rec.pid, 0);
        alive = true;
      } catch (err) {
        alive = err.code === "EPERM";
      }
      if (alive && rec.host === os.hostname()) {
        add("servers", "warn", `${rec.name} (pid ${rec.pid}) still runs, started by CrowdCode™ at ${rec.started_at}`, "if no CrowdCode™ is open: ccode servers stop");
      }
    }
  } catch {
    // no registry yet
  }
  const lock = path.join(stateDir, "training", "running.json");
  if (fs.existsSync(lock)) {
    add("training", "warn", "a fine-tuning run is recorded as running", "if no ccode train is running, the next start clears it");
  }

  // Pasting screenshots.
  const mobile = mobileOf({ env });
  const clip = mobile === "android" ? which("termux-clipboard-get") : mobile === "ish" ? (fs.existsSync("/dev/clipboard") ? "/dev/clipboard" : null) : process.platform === "linux" ? (fs.existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") || env.WSL_DISTRO_NAME ? which("powershell.exe") : which("wl-paste") ?? which("xclip")) : process.platform === "darwin" ? "/usr/bin/osascript" : "powershell";
  add("paste", clip ? "ok" : "warn", clip ? `clipboard: ${clip}` : "no clipboard tool: pasting screenshots will not work", clip ? null : mobile === "android" ? "install the Termux:API app, then pkg install termux-api" : mobile === "ish" ? "update iSH" : "install wl-clipboard (Wayland) or xclip (X11)");
  // Speaking (Ctrl+R): a recorder, the chosen microphone, and a model that hears audio.
  const rec = (await recorders({ env }))[0] ?? null;
  const mic = loadVoice(env);
  let hears = false;
  try {
    hears = loadServers(env).some((x) => x.role === "media");
  } catch {
    // a broken config is reported by its own check above
  }
  add("voice", rec ? (hears ? "ok" : "warn") : "warn", rec ? `recording with ${rec}, microphone: ${mic.name ?? mic.source ?? "the system's default"}${hears ? "" : "; no media model is set up to turn speech into text"}` : "no recording program: speaking (Ctrl+R) will not work", rec ? (hears ? null : "ccode setup: add a media model that hears audio (Qwen2.5-Omni), unless your model does") : recorderHint({ env }));
  // Enclawed's second factor, for the actions the person protects with /factor.
  try {
    const fw = await import("enclawed/framework");
    const st = await fw.secondFactorStatus({ env });
    const enrolled = describeFactors(st);
    const scopes = loadFactorScopes(env);
    add("second factor", scopes.length && !enrolled.length ? "fail" : "ok", `${enrolled.length ? `enrolled: ${enrolled.join(", ")}` : "none enrolled"}; needed for: ${scopes.length ? scopes.join(", ") : "nothing (/factor on … to protect your commands, always answers or /undo)"}`, scopes.length && !enrolled.length ? "enclawed auth enroll (a security key; --passkey for this computer's; --totp for an authenticator app, over SSH)" : null);
  } catch (err) {
    add("second factor", "warn", `could not read Enclawed's second factor: ${err.message}`, null);
  }
  add("models", env.HF_TOKEN ? "ok" : "ok", env.HF_TOKEN ? "HF_TOKEN is set (gated Hugging Face models)" : "HF_TOKEN not set (only needed for gated models)");
  return out;
}

export async function doctorCommand({ env = process.env, stdout = process.stdout } = {}) {
  const color = Boolean(stdout.isTTY) && !env.NO_COLOR;
  const mark = { ok: color ? "\x1b[32m✓\x1b[0m" : "✓", warn: color ? "\x1b[33m!\x1b[0m" : "!", fail: color ? "\x1b[31m✗\x1b[0m" : "✗" };
  const list = await checks({ env });
  let area = null;
  for (const c of list) {
    if (c.area !== area) {
      area = c.area;
      stdout.write(`\n${area}\n`);
    }
    stdout.write(`  ${mark[c.status]} ${c.text}${c.fix ? `\n      → ${c.fix}` : ""}\n`);
  }
  const fails = list.filter((c) => c.status === "fail").length;
  const warns = list.filter((c) => c.status === "warn").length;
  stdout.write(`\n${fails ? `${fails} problem(s) to fix` : "everything CrowdCode™ needs is in place"}${warns ? `, ${warns} warning(s)` : ""}.\n`);
  return fails ? 1 : 0;
}
