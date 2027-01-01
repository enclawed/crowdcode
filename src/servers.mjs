// Model servers CrowdCode™ runs for you: started when CrowdCode™ starts, stopped
// when it closes (DESIGN.md 2.3).
//
// They are listed once in <config>/crowdcode/config.json:
//
//   { "servers": [
//     { "name": "coder", "model": "~/models/Qwen2.5-Coder-32B-Instruct",
//       "vllm": "~/crowdcode-vllm/.venv/bin/vllm", "port": 8000,
//       "env": { "QUANTIZE": "fp8", "GPU_UTIL": "0.55" } },
//     { "name": "media", "role": "media", "model": "~/models/Qwen2.5-Omni-7B",
//       "vllm": "~/crowdcode-vllm/.venv/bin/vllm", "port": 8001,
//       "env": { "LORA": "0", "KV_CACHE": "4G", "MAX_MODEL_LEN": "12288" },
//       "args": ["--enforce-eager"] } ] }
//
// Where a server runs:
// - on this machine (the default): "model" and "vllm" are local paths;
// - on another machine of the LAN or intranet, started and stopped over SSH:
//   "ssh": "user@gpu-box" (key login), "model" and "vllm" are paths there,
//   "sshArgs" optional. The serve script is copied over; vLLM stays bound to
//   the remote machine's loopback and CrowdCode™ reaches it through an SSH
//   tunnel (local port "localPort", default "port"): nothing is exposed on the
//   network, and the traffic is encrypted;
// - already running elsewhere: "url": "http://gpu-box.lan:8000/v1", used as
//   is, never started or stopped; "apiKeyEnv" names the environment variable
//   holding its API key (never the key itself in this file).
//
// - A server already answering on its port is used as it is. If CrowdCode™ did
//   not start it, CrowdCode™ never stops it.
// - A server CrowdCode™ starts runs in its own process group, logs to
//   <state>/servers/<name>.log, and is recorded in <state>/servers/<name>.json.
// - Each session records the servers it uses. On close, a CrowdCode™-started
//   server is stopped (SIGTERM to its group, then SIGKILL after a grace
//   period) unless another live session still uses it.
// - A server left running by a session that died is adopted by the next
//   session (no reload), and stopped when that one closes.
//
// Node built-ins only.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownerAlive, writeFileAtomic } from "./lifecycle.mjs";
import { enclawedRefused } from "./model-client.mjs";
import { ensurePrivateDir, stateDirOf } from "./state.mjs";
import { activeRound, ollamaCreate } from "./round-serving.mjs";
import { nvidiaSmi } from "./hardware.mjs";

const INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVE_SCRIPT = path.join(INSTALL_DIR, "scripts", "vllm-serve.sh");
const AIRLLM_SCRIPT = path.join(INSTALL_DIR, "scripts", "airllm-serve.py");
/** The script that starts a runtime (vLLM's and AirLLM's; the others are started directly). */
const serveScriptOf = (engine) => (engine === "airllm" ? AIRLLM_SCRIPT : SERVE_SCRIPT);

/** CrowdCode™'s configuration directory: $CROWDCODE_CONFIG_DIR, else <XDG config or %APPDATA%>/crowdcode. */
export function configDirOf(env = process.env) {
  if (env.CROWDCODE_CONFIG_DIR) {
    return path.resolve(env.CROWDCODE_CONFIG_DIR);
  }
  const base = env.XDG_CONFIG_HOME || (process.platform === "win32" && env.APPDATA) || path.join(os.homedir(), ".config");
  return path.join(base, "crowdcode");
}

const expand = (p) => (typeof p === "string" && (p === "~" || p.startsWith("~/")) ? path.join(os.homedir(), p.slice(1)) : p);

/** The llama-server program of a configured server, replaced (a new llama.cpp build): kept in config.json. */
export function saveServerBin(name, bin, env = process.env) {
  const file = path.join(configDirOf(env), "config.json");
  try {
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const s of c.servers ?? []) {
      if (s.name === name) {
        s.bin = bin;
      }
    }
    writeFileAtomic(file, `${JSON.stringify(c, null, 2)}\n`);
  } catch {
    // no config to change
  }
}

/** The llama.cpp projector (mmproj-…gguf) in a GGUF model's folder, or null. */
export function projectorOf(model) {
  try {
    const dir = path.dirname(model);
    const f = fs.readdirSync(dir).filter((n) => /^mmproj.*\.gguf$/i.test(n)).sort((a, b) => (/q8_0/i.test(b) ? 1 : 0) - (/q8_0/i.test(a) ? 1 : 0))[0];
    return f ? path.join(dir, f) : null;
  } catch {
    return null;
  }
}

/** The configured servers, checked and with defaults: [] when there is no config. Throws on a malformed one. */
export function loadServers(env = process.env) {
  const file = path.join(configDirOf(env), "config.json");
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") {
      return [];
    }
    throw new Error(`${file}: ${err.message}`);
  }
  const list = Array.isArray(cfg?.servers) ? cfg.servers : [];
  return list.map((s, i) => {
    const where = `${file}: servers[${i}]`;
    if (!s || typeof s.name !== "string" || !/^[a-z0-9-]{1,32}$/.test(s.name)) {
      throw new Error(`${where}: "name" must be 1-32 of a-z, 0-9, -`);
    }
    if (s.url !== undefined) {
      let u;
      try {
        u = new URL(s.url);
      } catch {
        throw new Error(`${where}: "url" is not a URL`);
      }
      if (!/^https?:$/.test(u.protocol)) {
        throw new Error(`${where}: "url" must be http or https`);
      }
      if (s.apiKeyEnv !== undefined && !/^[A-Z_][A-Z0-9_]*$/.test(s.apiKeyEnv)) {
        throw new Error(`${where}: "apiKeyEnv" must name an environment variable`);
      }
      return { name: s.name, role: s.role === "media" ? "media" : "coder", kind: "url", baseUrl: u.href.replace(/\/+$/, ""), apiKey: s.apiKeyEnv ? (process.env[s.apiKeyEnv] ?? null) : null, model: null, port: Number(u.port) || null, startTimeoutSec: 60 };
    }
    if (typeof s.model !== "string" || !s.model) {
      throw new Error(`${where}: "model" (the model directory, GGUF file or Ollama name) is missing`);
    }
    const engine = s.engine ?? "vllm";
    if (!ENGINES.includes(engine)) {
      throw new Error(`${where}: "engine" must be one of ${ENGINES.join(", ")}`);
    }
    if (s.ctx !== undefined && (!Number.isInteger(s.ctx) || s.ctx < 2048)) {
      throw new Error(`${where}: "ctx" must be a whole number of tokens, at least 2048`);
    }
    if (s.ssh !== undefined && (typeof s.ssh !== "string" || !/^[\w.@-]+$/.test(s.ssh) || s.ssh.startsWith("-"))) {
      throw new Error(`${where}: "ssh" must be a host or user@host`);
    }
    if (s.sshArgs !== undefined && (!Array.isArray(s.sshArgs) || s.sshArgs.some((a) => typeof a !== "string"))) {
      throw new Error(`${where}: "sshArgs" must be a list of strings`);
    }
    const port = s.port ?? (engine === "ollama" ? 11434 : engine === "llama.cpp" ? 8080 : engine === "airllm" ? 8090 : engine === "mlx" ? 8088 : 8000);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`${where}: "port" must be 1024-65535`);
    }
    const envVars = s.env ?? {};
    if (typeof envVars !== "object" || Object.values(envVars).some((v) => typeof v !== "string")) {
      throw new Error(`${where}: "env" must map names to strings`);
    }
    if (s.args !== undefined && (!Array.isArray(s.args) || s.args.some((a) => typeof a !== "string"))) {
      throw new Error(`${where}: "args" must be a list of strings`);
    }
    if (s.source !== undefined && (typeof s.source !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(s.source))) {
      throw new Error(`${where}: "source" must be a Hugging Face model id (ORG/NAME)`);
    }
    const remote = typeof s.ssh === "string";
    const localPort = s.localPort ?? port;
    if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) {
      throw new Error(`${where}: "localPort" must be 1024-65535`);
    }
    const out = {
      name: s.name,
      role: s.role === "media" || s.role === "voice" ? s.role : "coder",
      engine,
      ctx: s.ctx ?? null,
      // The runtime's program: vLLM, llama.cpp's llama-server, ollama, or the Python that has AirLLM or MLX.
      bin: defaultBin(engine, s, remote),
      kind: remote ? "ssh" : "local",
      ssh: remote ? s.ssh : null,
      sshArgs: s.sshArgs ?? [],
      // Remote paths stay as written (~ expands on that machine); an Ollama model is a name.
      model: remote || engine === "ollama" ? s.model : path.resolve(expand(s.model)),
      vllm: remote ? (s.vllm ?? "vllm") : s.vllm ? path.resolve(expand(s.vllm)) : "vllm",
      port,
      localPort,
      env: envVars,
      args: s.args ?? [],
      // AirLLM splits a model into layers on its first start: hours for a very large one.
      startTimeoutSec: Number.isInteger(s.startTimeoutSec) && s.startTimeoutSec > 0 ? s.startTimeoutSec : engine === "airllm" ? 4 * 3600 : 900,
      baseUrl: `http://127.0.0.1:${remote ? localPort : port}/v1`,
      apiKey: null,
    };
    // The Hugging Face repo of the original weights, when `ccode models use` recorded it (what fine-tuning trains on).
    if (s.source) {
      out.source = s.source;
    }
    // llama.cpp, Ollama and MLX: the newest fine-tuning round prepared for this model (round-serving.mjs), used on every start.
    const round = activeRound(stateDirOf(env), out);
    if (round) {
      out.round = round;
    }
    return out;
  });
}

/** The runtimes CrowdCode™ can run a model with (mlx: mlx_lm.server, Apple silicon). */
export const ENGINES = ["vllm", "llama.cpp", "ollama", "airllm", "mlx"];

/** Where `ccode install airllm` puts its Python (a virtual environment of its own). */
export const AIRLLM_PYTHON = (home = os.homedir()) => path.join(home, ".local", "share", "crowdcode", "runtimes", "airllm", "venv", "bin", "python");
/** The training environment's Python (`ccode install trainer`): on a Mac it has mlx-lm, whose mlx_lm.server is the MLX runtime. */
export const MLX_PYTHON = (home = os.homedir()) => path.join(home, ".local", "share", "crowdcode", "runtimes", "trainer", "venv", "bin", "python");

function defaultBin(engine, s, remote) {
  const given = s.bin ?? (engine === "vllm" ? s.vllm : null);
  if (given) {
    return remote ? given : path.resolve(expand(given));
  }
  if (engine === "airllm") {
    return remote ? "~/.local/share/crowdcode/runtimes/airllm/venv/bin/python" : AIRLLM_PYTHON();
  }
  if (engine === "mlx") {
    return remote ? "~/.local/share/crowdcode/runtimes/trainer/venv/bin/python" : MLX_PYTHON();
  }
  return engine === "ollama" ? "ollama" : engine === "llama.cpp" ? "llama-server" : "vllm";
}

/**
 * The name the model is served as: vLLM and llama.cpp serve the folder or file name; Ollama its own
 * name, or the model built with the newest fine-tuning round (crowdcode-<model>-rNNNN).
 */
export const servedName = (s) => (s.engine === "ollama" ? (s.round?.ollama ?? s.model) : path.basename(s.model).replace(/\.gguf$/i, ""));

/**
 * The model to ask server `s` for by name: llama.cpp, Ollama and AirLLM serve the one configured.
 * MLX: "default_model", mlx_lm.server's name for the model and adapter it was started with (any
 * other name it would load, or download, as a model of its own). null for vLLM (it picks the
 * newest fine-tuning round itself) and for a server at an address, whose models CrowdCode™ does
 * not choose.
 */
export const modelToAsk = (s) => (s && s.model && s.kind !== "url" && (s.engine ?? "vllm") !== "vllm" ? (s.engine === "mlx" ? "default_model" : servedName(s)) : null);

/**
 * How a runtime is started: { cmd, args, env }. vLLM through scripts/vllm-serve.sh
 * (adapters, tool parser, quantization); llama.cpp's llama-server with the GGUF file,
 * every layer on the GPU and the chat template's tool calls (--jinja); ollama serve,
 * bound to loopback; AirLLM through scripts/airllm-serve.py (one layer at a time,
 * 4-bit compressed by default, its per-layer split kept next to the model).
 */
/**
 * For vLLM on NVIDIA: the computer's own CUDA toolkit, when it is no newer than the
 * driver. Triton (vLLM's kernel compiler) brings a newer ptxas than a DGX Spark's
 * driver (CUDA 13.0) loads: "the provided PTX was compiled with an unsupported
 * toolchain". The toolkit DGX OS installs matches its driver: Triton compiles with
 * its ptxas, and FlashInfer finds its nvcc. A setting of the person's own wins.
 * Returns the variables to add ({} when there is nothing to do), and why.
 */
export function cudaToolkitEnv({ env = process.env, driverCuda = driverCudaVersion(), exists = fs.existsSync, read = (f) => fs.readFileSync(f, "utf8") } = {}) {
  const home = env.CUDA_HOME || env.CUDA_PATH || "/usr/local/cuda";
  const ptxas = path.join(home, "bin", "ptxas");
  if (!driverCuda || !exists(ptxas)) {
    return {};
  }
  let tk = null;
  try {
    tk = JSON.parse(read(path.join(home, "version.json")))?.cuda?.version ?? null;
  } catch {
    tk = null;
  }
  const mm = (v) => String(v).split(".").map(Number);
  const [a, b] = [mm(tk ?? ""), mm(driverCuda)];
  if (!tk || a[0] > b[0] || (a[0] === b[0] && (a[1] ?? 0) > (b[1] ?? 0))) {
    return {}; // a toolkit newer than the driver would make the same mismatch
  }
  const out = {};
  if (!env.TRITON_PTXAS_PATH) {
    out.TRITON_PTXAS_PATH = ptxas;
  }
  if (!env.CUDA_HOME) {
    out.CUDA_HOME = home;
  }
  const bin = path.join(home, "bin");
  if (!String(env.PATH ?? "").split(path.delimiter).includes(bin)) {
    out.PATH = [bin, env.PATH].filter(Boolean).join(path.delimiter);
  }
  return out;
}

/**
 * vLLM options for this GPU. A GB10 (DGX Spark, compute capability 12.1) on a CUDA
 * 13.0 driver cannot load vLLM's prebuilt FlashAttention kernels ("the provided PTX
 * was compiled with an unsupported toolchain"): Triton's attention, compiled here by
 * the computer's own toolkit (cudaToolkitEnv), starts. A newer driver loads them, and
 * an attention backend the person chose is kept.
 */
export function vllmGpuArgs({ args = [], driverCuda = driverCudaVersion(), computeCap = gpuComputeCap() } = {}) {
  if (args.some((a) => /^--attention-backend(=|$)/.test(a)) || !driverCuda || !computeCap) {
    return [];
  }
  const [maj, min] = String(driverCuda).split(".").map(Number);
  const oldDriver = maj < 13 || (maj === 13 && (min ?? 0) === 0);
  return computeCap === "12.1" && oldDriver ? ["--attention-backend", "TRITON_ATTN"] : [];
}

let computeCap;
/** The first GPU's compute capability from nvidia-smi ("12.1"), or null; asked once. */
function gpuComputeCap() {
  if (computeCap === undefined) {
    try {
      const out = execFileSync(nvidiaSmi(), ["--query-gpu=compute_cap", "--format=csv,noheader"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
      computeCap = out.trim().split("\n")[0]?.trim() || null;
    } catch {
      computeCap = null;
    }
  }
  return computeCap;
}

let driverCuda;
/** The driver's CUDA version from nvidia-smi ("13.0"), or null; asked once. */
function driverCudaVersion() {
  if (driverCuda === undefined) {
    try {
      const out = execFileSync(nvidiaSmi(), [], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
      driverCuda = /CUDA Version:\s*([\d.]+)/.exec(out)?.[1] ?? null;
    } catch {
      driverCuda = null;
    }
  }
  return driverCuda;
}

export function launchOf(s, script = null) {
  script ??= serveScriptOf(s.engine);
  const ctx = String(s.ctx ?? s.env.MAX_MODEL_LEN ?? 32768);
  if (s.engine === "llama.cpp") {
    // A fine-tuning round: its GGUF LoRA applied to the model as served (round-serving.mjs).
    const lora = s.round?.lora ? ["--lora", s.round.lora] : [];
    // The projector next to the model (mmproj-…gguf): with it llama.cpp takes pictures and sound.
    const proj = s.mmproj ?? projectorOf(s.model);
    return { cmd: s.bin, args: ["-m", s.model, ...(proj ? ["--mmproj", proj] : []), "--host", "127.0.0.1", "--port", String(s.port), "-c", ctx, "--jinja", "-ngl", s.env.GPU_LAYERS ?? "999", "--alias", servedName(s), ...lora, ...s.args], env: { ...s.env } };
  }
  if (s.engine === "airllm") {
    const shards = s.env.AIRLLM_SHARDS ?? path.join(path.dirname(s.model), ".airllm", path.basename(s.model));
    const args = [script, s.model, "--port", String(s.port), "--name", servedName(s), "--ctx", String(s.ctx ?? s.env.MAX_MODEL_LEN ?? 8192), "--compression", s.env.COMPRESSION ?? "4bit", "--shards", shards, ...s.args];
    return { cmd: s.bin, args, env: { ...s.env, PYTHONUNBUFFERED: "1" } };
  }
  if (s.engine === "mlx") {
    // mlx_lm.server from the training environment (-s: not the person's own packages); a
    // fine-tuning round with --adapter-path; offline: it never downloads a model a request names.
    const adapter = s.round?.mlx ? ["--adapter-path", s.round.mlx] : [];
    return { cmd: s.bin, args: ["-s", "-m", "mlx_lm.server", "--model", s.model, "--host", "127.0.0.1", "--port", String(s.port), ...adapter, ...s.args], env: { ...s.env, HF_HUB_OFFLINE: "1", PYTHONUNBUFFERED: "1" } };
  }
  if (s.engine === "ollama") {
    return { cmd: s.bin, args: ["serve", ...s.args], env: { ...s.env, OLLAMA_HOST: `127.0.0.1:${s.port}`, OLLAMA_CONTEXT_LENGTH: ctx } };
  }
  return { cmd: "bash", args: [script, s.model, ...s.args], env: { ...s.env, PORT: String(s.port), VLLM: s.bin } };
}

export const registryDir = (stateDir) => ensurePrivateDir(path.join(stateDir, "servers"));
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

async function answers(baseUrl, timeoutMs = 1500, apiKey = null) {
  try {
    const r = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(timeoutMs), headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
    return r.ok;
  } catch (err) {
    if (err?.name === "EgressDeniedError") {
      throw enclawedRefused(err, baseUrl); // Enclawed's policy: no point waiting
    }
    return false;
  }
}

/**
 * Only one session starts a given server: an exclusive lock file per server name, held while
 * a session checks for the server and starts it. Two sessions opening at the same moment
 * would otherwise both start the model (two copies loading on one GPU, one losing the port).
 * A lock whose session is gone, or older than `staleMs`, is taken over. Resolves to release().
 */
export async function launchLock(stateDir, name, { waitMs = 30 * 60 * 1000, staleMs = 30 * 60 * 1000, pollMs = 250 } = {}) {
  const file = path.join(registryDir(stateDir), `${name}.lock`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }));
      fs.closeSync(fd);
      let released = false;
      return () => {
        if (!released) {
          released = true;
          fs.rmSync(file, { force: true });
        }
      };
    } catch (err) {
      if (err.code !== "EEXIST") {
        throw err;
      }
    }
    const held = readJson(file);
    const gone = !held || (held.host === os.hostname() && !pidAlive(held.pid)) || Date.now() - (held.at ?? 0) > staleMs;
    if (gone) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`server ${name}: another CrowdCode™ session has been starting it for too long (lock ${file})`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** The running CrowdCode™-started server of this name: its record, or null (gone or never started). */
/** Whether a model server uses the GPU (llama.cpp with GPU_LAYERS=0 runs on the CPU only). */
function onGpu(s) {
  return !(s.engine === "llama.cpp" && String(s.env?.GPU_LAYERS ?? "") === "0");
}

/** The same model: a record's and a configured server's model path. */
function sameModel(rec, s) {
  return (rec.model ?? null) === (s.model ?? null);
}

/** The records of the model servers CrowdCode™ started on this computer that still run. */
function liveRecords(stateDir) {
  let names = [];
  try {
    names = fs.readdirSync(registryDir(stateDir)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return names.map((f) => managedRecord(stateDir, f.slice(0, -5))).filter((r) => r && typeof r.port === "number");
}

/** CrowdCode™'s own server on this port, or null. */
function recordOnPort(stateDir, port) {
  return liveRecords(stateDir).find((r) => r.port === port) ?? null;
}

/** The program listening on a TCP port of this computer: { pid, name } or null. */
export function listenerOf(port, { platform = process.platform } = {}) {
  try {
    if (platform === "linux") {
      const out = execFileSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 });
      const m = /users:\(\("([^"]+)",pid=(\d+)/.exec(out);
      return m ? { name: m[1], pid: Number(m[2]) } : null;
    }
    if (platform === "darwin") {
      const pid = Number(execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim().split("\n")[0]);
      if (!pid) {
        return null;
      }
      const name = execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim();
      return { pid, name: path.basename(name) };
    }
    if (platform === "win32") {
      const out = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
      const line = out.split(/\r?\n/).find((l) => new RegExp(`:${port}\\s+\\S+\\s+LISTENING`).test(l));
      const pid = line ? Number(line.trim().split(/\s+/).pop()) : 0;
      return pid ? { pid, name: null } : null;
    }
  } catch {
    // no ss/lsof/netstat, or not allowed: the message goes without the program
  }
  return null;
}

/** The error for a server on a CrowdCode™ port that CrowdCode™ did not start: what runs there and how to stop it. */
function foreignServer(s) {
  const l = listenerOf(s.port);
  const who = l ? `${l.name ? `${l.name}, ` : ""}process ${l.pid}` : "a program CrowdCode™ did not start";
  const stop = l
    ? process.platform === "win32"
      ? `stop it with: taskkill /PID ${l.pid} (add /F if it does not stop)`
      : `stop it with: kill ${l.pid} (or kill -9 ${l.pid} if it does not stop)`
    : process.platform === "win32"
      ? `find it with: netstat -ano | findstr :${s.port}`
      : `find it with: ${process.platform === "darwin" ? `lsof -nP -iTCP:${s.port} -sTCP:LISTEN` : `ss -ltnp 'sport = :${s.port}'`}`;
  return Object.assign(
    new Error(
      `server ${s.name}: port ${s.port} is taken by a model server CrowdCode™ did not start (${who}). CrowdCode™ uses only model servers it starts and stops itself, so it will not use this one.\n` +
        `  To go on: ${stop}, then start CrowdCode™ again.\n` +
        `  Or keep it: run ccode setup and choose "On a server that is already running, at an address I know" with http://127.0.0.1:${s.port}/v1, or choose another port.`,
    ),
    { code: "FOREIGN_SERVER", port: s.port, listener: l },
  );
}

function managedRecord(stateDir, name) {
  const rec = readJson(path.join(registryDir(stateDir), `${name}.json`));
  if (rec && typeof rec.pid === "number" && rec.host === os.hostname() && pidAlive(rec.pid)) {
    return rec;
  }
  if (rec) {
    fs.rmSync(path.join(registryDir(stateDir), `${name}.json`), { force: true });
  }
  return null;
}

/** Live sessions (other than `exceptDir`) that use server `name`. */
export function otherUsers(stateDir, name, exceptDir) {
  const root = path.join(stateDir, "sessions");
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return 0;
  }
  let n = 0;
  for (const s of names) {
    const dir = path.join(root, s);
    if (dir === exceptDir) {
      continue;
    }
    const uses = readJson(path.join(dir, "servers.json"));
    if (Array.isArray(uses) && uses.includes(name) && ownerAlive(readJson(path.join(dir, "owner.json")))) {
      n++;
    }
  }
  return n;
}

/** A server log's cause lines and last lines (this start only); also in bug reports (bug-report.mjs). */
export function tail(file, lines = 15) {
  try {
    const all = fs.readFileSync(file, "utf8").split("\n");
    // This start only (from its "--- <time> starting" line).
    const from = all.findLastIndex((l) => /^--- \S+ starting /.test(l));
    const run = all.slice(Math.max(0, from));
    const last = run.slice(-lines);
    // A Python traceback's last lines are the wrapper's; the cause is earlier: the
    // exception each traceback ends with, and compiler or CUDA errors. vLLM prefixes
    // its engine's lines ("(EngineCore pid=1) ERROR 12-10 18:35:24 [core.py:1808] "):
    // without it, a line is judged by what it says, not by the word ERROR.
    const bare = (l) => l.replace(/^\(\w+ pid=\d+\)\s*/, "").replace(/^(ERROR|WARNING|INFO|DEBUG)\s+[\d-]+ [\d:.]+ \[[^\]]+\]\s*/, "");
    const said = new Set();
    const cause = run
      .slice(0, -lines)
      .map(bare)
      .filter((l) => {
        const t = l.trim();
        if (!t || /^File "/.test(t) || /^[\^~ ]+$/.test(t) || said.has(t)) {
          return false;
        }
        const hit =
          /^[A-Za-z_][\w.]*(Error|Exception|Exit)\b(:|$)/.test(t) || // the exception a traceback ends with
          /fatal error|\berror:|ptxas|CUDA error|not compatible|no kernel image|out of memory|compute capability|not supported/i.test(t);
        if (hit) {
          said.add(t);
        }
        return hit;
      })
      .slice(-10);
    return cause.length ? `${cause.join("\n")}\n  ...\n${last.join("\n")}` : last.join("\n");
  } catch {
    return "(no log)";
  }
}

/**
 * Make every configured server available for this session. Returns a handle:
 * { ready(role) → Promise (resolves when the servers of that role answer,
 * rejects with the log's tail if one failed), used: names, stop() }.
 * `progress(text)`: a status line while waiting (null: quiet).
 */
export function startServers({ servers, stateDir, sessionDir, progress = null, spawnImpl = spawn, hostCheck = null, ask = null }) {
  const used = [];
  const ollamaLoadedByUs = new Set();
  const waits = new Map();
  // Set when the session closes: a server whose turn to start comes after that is not started
  // (it would outlive the session), and stop() waits for one already starting, then stops it.
  let closing = false;
  const recordUse = () => writeFileAtomic(path.join(sessionDir, "servers.json"), JSON.stringify(used));
  // One after another, coding models first: two vLLM servers loading at once on one GPU
  // misjudge each other's memory (under WSL vLLM cannot tell its own from another's).
  let previous = Promise.resolve();
  for (const s of [...servers].sort((a, b) => (a.role === "coder" ? 0 : 1) - (b.role === "coder" ? 0 : 1))) {
    used.push(s.name);
    const after = previous;
    const p = after.then(() => bringUp(s));
    waits.set(s.name, p);
    previous = p.catch(() => {});
  }
  recordUse();

  /**
   * Ollama: the model pulled if missing (Ollama's own download, after Enclawed's host rule
   * is checked), and noted when CrowdCode™ is the one loading it (it unloads it at the end).
   */
  async function ollamaReady(s) {
    if (s.engine !== "ollama") {
      return;
    }
    const root = s.baseUrl.replace(/\/v1$/, "");
    const tags = await fetch(`${root}/api/tags`).then((r) => r.json()).catch(() => ({ models: [] }));
    const want = servedName(s);
    const same = (m) => m.name === want || m.model === want || m.name === `${want}:latest`;
    const base = (m) => m.name === s.model || m.model === s.model || m.name === `${s.model}:latest`;
    const rebuild = Boolean(s.round?.ollama && s.round.lora && !(tags.models ?? []).some(same));
    if (!(tags.models ?? []).some(rebuild ? base : same)) {
      if (hostCheck && !hostCheck("registry.ollama.ai")) {
        throw new Error(`server ${s.name}: ${s.model} is not pulled yet, and Enclawed's policy does not allow registry.ollama.ai (allow it with ccode setup, or run: ollama pull ${s.model})`);
      }
      // Ollama resumes a pull where it stopped: a dropped or stalled connection to its
      // registry (Wi-Fi, a sleeping laptop) is tried again a few times, waiting longer each time.
      const waits = pullWaitsMs;
      for (let attempt = 0; ; attempt++) {
        try {
          await ollamaPull(root, s, progress);
          break;
        } catch (err) {
          const reason = String(err?.cause?.code ?? err?.message ?? err);
          if (!pullRetryable(err) || attempt >= waits.length) {
            throw new Error(`server ${s.name}: ollama could not pull ${s.model}${attempt ? ` (tried ${attempt + 1} times)` : ""}: ${reason}${pullRetryable(err) ? "; check the internet connection, then try again: the pull resumes where it stopped" : ""}`);
          }
          progress?.({ ...s, pulling: null, retry: attempt + 1, reason }, 0);
          await new Promise((res) => setTimeout(res, waits[attempt]));
        }
      }
    }
    if (rebuild) {
      // The fine-tuning round's model is not in this Ollama (another Ollama, or removed): built again from its GGUF LoRA.
      await ollamaCreate(s, { name: s.round.ollama, lora: s.round.lora, dir: path.dirname(s.round.lora) });
    }
    const ps = await fetch(`${root}/api/ps`).then((r) => r.json()).catch(() => ({ models: [] }));
    if (!(ps.models ?? []).some(same)) {
      ollamaLoadedByUs.add(s.name);
    }
  }

  async function bringUp(s) {
    const started = Date.now();
    if (closing) {
      throw new Error(`server ${s.name}: not started, the session is closing`);
    }
    // A model server CrowdCode™ runs on this computer (not one given by url, not the Ollama
    // service, not one on another machine) is always one CrowdCode™ started: a server answering
    // on its port that CrowdCode™ did not start is never used (CrowdCode™ cannot stop it, and
    // it may be serving another model); the person is told what runs there and how to stop it.
    const local = s.kind !== "url" && s.kind !== "ssh" && s.engine !== "ollama";
    if (await answers(s.baseUrl, 1500, s.apiKey)) {
      if (!local) {
        await ollamaReady(s);
        return { name: s.name, started: false };
      }
      const mine = recordOnPort(stateDir, s.port);
      if (!mine) {
        throw foreignServer(s);
      }
      if (mine.name === s.name && sameModel(mine, s)) {
        return { name: s.name, started: false }; // CrowdCode™'s own, serving this model: used, not started again
      }
      // CrowdCode™'s, on this port, for another model or setup: handled below (stopped, then this one started).
    }
    if (s.kind === "url") {
      throw new Error(`server ${s.name}: ${s.baseUrl} does not answer (CrowdCode™ does not start servers given by url)`);
    }
    if (s.kind === "ssh") {
      return bringUpRemote(s, started);
    }
    let rec = managedRecord(stateDir, s.name);
    // A server CrowdCode™ started for an earlier setup of this name (another model or port, as
    // after `ccode setup` changed it): stopped, so it does not keep its model in memory.
    if (rec && (rec.port !== s.port || !sameModel(rec, s))) {
      process.stderr.write(`  stopping ${s.name} from the earlier setup (${path.basename(rec.model ?? "")} on port ${rec.port})\n`);
      await stopGroup(rec.pid, 20_000);
      fs.rmSync(path.join(registryDir(stateDir), `${s.name}.json`), { force: true });
      rec = null;
    }
    // One model per GPU on this computer: a model server another CrowdCode™ session started
    // for another model (another name, or the same name's port) is stopped before this one
    // starts, instead of two models loading on one GPU and starving each other. The same model
    // already served by CrowdCode™ is used as it is, never started twice.
    if (!rec && (onGpu(s) || recordOnPort(stateDir, s.port))) {
      for (const other of liveRecords(stateDir)) {
        if (other.name === s.name || used.includes(other.name) && servers.some((x) => x.name === other.name && sameModel(other, x))) {
          continue; // this session's own (its other roles)
        }
        if (other.gpu === false && other.port !== s.port) {
          continue; // a model on the CPU leaves the GPU free (unless it holds this server's port)
        }
        if (sameModel(other, s)) {
          s.port = other.port;
          s.baseUrl = `http://127.0.0.1:${other.port}/v1`;
          process.stderr.write(`  ${s.name}: ${path.basename(s.model ?? "")} already runs (started by CrowdCode™ as ${other.name}): using it\n`);
          return { name: s.name, started: false };
        }
        process.stderr.write(`  stopping ${other.name} (${path.basename(other.model ?? "")}), which another CrowdCode™ session started: one model per GPU, and this session needs ${path.basename(s.model ?? "")}\n`);
        await stopGroup(other.pid, 20_000);
        fs.rmSync(path.join(registryDir(stateDir), `${other.name}.json`), { force: true });
      }
    }
    // Another session may be starting this very server: one at a time decides and starts.
    const release = rec ? () => {} : await launchLock(stateDir, s.name);
    try {
      if (!rec && (await answers(s.baseUrl, 1500, s.apiKey))) {
        release();
        if (!local) {
          await ollamaReady(s);
          return { name: s.name, started: false }; // the Ollama service: shared
        }
        const mine = recordOnPort(stateDir, s.port);
        if (!mine) {
          throw foreignServer(s);
        }
        return { name: s.name, started: false }; // another session started it meanwhile: shared
      }
      rec = rec ?? managedRecord(stateDir, s.name);
    } catch (err) {
      release();
      throw err;
    }
    // Checked and started under the lock; the record written, other sessions find it and wait.
    try {
      if (!rec) {
        if ((s.engine === "vllm" || s.engine === "airllm" || s.engine === "mlx") && !fs.existsSync(path.join(s.model, "config.json"))) {
          throw new Error(`server ${s.name}: ${s.model} is not a model directory (no config.json)`);
        }
        if (s.engine === "airllm" && path.isAbsolute(s.bin) && !fs.existsSync(s.bin)) {
          // fix: the app's page shows it as a button (fixes.mjs); the terminal shows the command.
          throw Object.assign(new Error(`server ${s.name}: AirLLM is not installed (${s.bin} is missing): ccode install airllm`), { fix: { action: "install-runtime", args: { engine: "airllm" } } });
        }
        if (s.engine === "mlx" && path.isAbsolute(s.bin) && !fs.existsSync(s.bin)) {
          throw new Error(`server ${s.name}: MLX is not installed (${s.bin} is missing): ccode install trainer`);
        }
        if (s.engine === "llama.cpp" && !(fs.existsSync(s.model) && /\.gguf$/i.test(s.model))) {
          throw new Error(`server ${s.name}: ${s.model} is not a GGUF file`);
        }
        if (s.engine === "llama.cpp" && path.isAbsolute(s.bin ?? "") && fs.existsSync(s.bin)) {
          const ir = await import("./install-runtime.mjs");
          // An NVIDIA GPU that llama.cpp cannot see (asked with --list-devices): its CUDA libraries
          // not next to it (an install from before 1.0.8), or a build without CUDA (installed while
          // the GPU was not seen, as by 1.0.19 under WSL). Repaired before the model starts, so it
          // runs on the GPU instead of quietly on the CPU.
          if (process.platform === "linux" && ir.ownLlamaBuild(s.bin)) {
            const cudaV = await ir.cudaVersion().catch(() => null);
            if (cudaV && !(await ir.llamaSeesCuda(s.bin))) {
              const say = (t) => process.stderr.write(`  ${t}\n`);
              if (ir.isCudaBuild(s.bin) && ir.repairCudaLibs(s.bin) && (await ir.llamaSeesCuda(s.bin))) {
                say("llama.cpp could not see the NVIDIA GPU (its CUDA libraries were not next to it): fixed, the model runs on the GPU");
              } else {
                say(`llama.cpp cannot use this computer's NVIDIA GPU (CUDA ${cudaV}) as installed: installing its CUDA build so the model runs on the GPU …`);
                try {
                  const bin = await ir.installLlamaCpp({ stdout: process.stderr, cuda: cudaV, ask });
                  s.bin = bin;
                  saveServerBin(s.name, bin);
                  say((await ir.llamaSeesCuda(bin)) ? "llama.cpp now uses the NVIDIA GPU" : `llama.cpp still sees no GPU (${(await ir.cudaLibsMissing(bin)).join(", ") || "no reason given"}); the model runs on the CPU`);
                } catch (err) {
                  say(`could not install llama.cpp's CUDA build (${err.message}); the model runs on the CPU for now`);
                }
              }
            }
          }
          // An install from before CrowdCode™ checked its libraries (libgomp missing on WSL): repaired here.
          await ir.ensureLibs(s.bin, { ask, say: (t) => process.stderr.write(`  ${t}\n`) });
        }
        const log = path.join(registryDir(stateDir), `${s.name}.log`);
        const fd = fs.openSync(log, "a", 0o600);
        fs.writeSync(fd, `\n--- ${new Date().toISOString()} starting ${s.name} (${s.engine}): ${s.model} on :${s.port}\n`);
        const l = launchOf(s);
        const cuda = s.engine === "vllm" ? cudaToolkitEnv() : {};
        // vLLM's own environment's programs (ninja for FlashInfer's kernel builds) by
        // name: vLLM is started by its full path, so its bin folder is not on PATH.
        if (s.engine === "vllm" && path.isAbsolute(s.bin ?? "")) {
          const venvBin = path.dirname(s.bin);
          const base = cuda.PATH ?? process.env.PATH ?? "";
          if (!base.split(path.delimiter).includes(venvBin)) {
            cuda.PATH = [base, venvBin].filter(Boolean).join(path.delimiter);
          }
        }
        const gpuArgs = s.engine === "vllm" ? vllmGpuArgs({ args: s.args ?? [] }) : [];
        if (gpuArgs.length) {
          l.args = [...l.args, ...gpuArgs];
          fs.writeSync(fd, `CrowdCode: ${gpuArgs.join(" ")} (this GPU's driver cannot load vLLM's prebuilt FlashAttention kernels)\n`);
        }
        if (cuda.TRITON_PTXAS_PATH) {
          fs.writeSync(fd, `CrowdCode: Triton compiles with this computer's CUDA toolkit (${cuda.TRITON_PTXAS_PATH}), which its driver loads\n`);
        }
        if (s.engine === "llama.cpp" && fs.existsSync("/usr/lib/wsl/lib/libcuda.so.1")) {
          // WSL's GPU driver (libcuda) lives in /usr/lib/wsl/lib, which not every WSL's loader searches.
          const base = process.env.LD_LIBRARY_PATH ?? "";
          if (!base.split(":").includes("/usr/lib/wsl/lib")) {
            cuda.LD_LIBRARY_PATH = ["/usr/lib/wsl/lib", base].filter(Boolean).join(":");
          }
        }
        if (closing) {
          fs.closeSync(fd);
          throw new Error(`server ${s.name}: not started, the session is closing`);
        }
        const child = spawnImpl(l.cmd, l.args, {
          env: { ...process.env, ...cuda, ...l.env },
          detached: true,
          stdio: ["ignore", fd, fd],
        });
        child.on?.("error", (err) => fs.appendFileSync(log, `could not start ${l.cmd}: ${err.message}\n`));
        fs.closeSync(fd);
        child.unref();
        rec = { name: s.name, pid: child.pid, port: s.port, host: os.hostname(), log, started_at: new Date().toISOString(), model: s.model, gpu: onGpu(s) };
        writeFileAtomic(path.join(registryDir(stateDir), `${s.name}.json`), JSON.stringify(rec));
      }
    } finally {
      release();
    }
    const label = path.basename(s.model);
    for (;;) {
      if (await answers(s.baseUrl)) {
        await ollamaReady(s);
        return { name: s.name, started: true, seconds: Math.round((Date.now() - started) / 1000) };
      }
      if (!rec.pid || !pidAlive(rec.pid)) {
        fs.rmSync(path.join(registryDir(stateDir), `${s.name}.json`), { force: true });
        const last = tail(rec.log);
        const vulkan = s.engine === "llama.cpp" && /VK_ERROR|ggml_vulkan/.test(last) && fs.existsSync("/dev/nvidia0");
        const noHeaders = /Python\.h: No such file/.test(last);
        throw Object.assign(new Error(`server ${s.name} (${label}) stopped while starting. Last lines of ${rec.log}:\n${last}${vulkan ? "\nThis llama.cpp is the Vulkan build; on an NVIDIA GPU (and a DGX Spark) install the CUDA build: ccode install llama.cpp" : ""}${noHeaders ? "\nThis vLLM's Python has no C headers (Python.h), which vLLM compiles with when it starts. Install vLLM again, with a Python of CrowdCode™'s own that has them (no sudo): ccode install vllm" : ""}`), vulkan || noHeaders ? { fix: { action: "install-runtime", args: { engine: vulkan ? "llama.cpp" : "vllm" } } } : {});
      }
      const secs = Math.round((Date.now() - started) / 1000);
      if (secs > s.startTimeoutSec) {
        throw new Error(`server ${s.name} (${label}) did not answer within ${s.startTimeoutSec} s; log: ${rec.log}`);
      }
      progress?.(s, secs);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** A server on another machine: start it over SSH (unless it already runs there), then tunnel to it. */
  async function bringUpRemote(s, started) {
    const label = path.basename(s.model);
    let rec = readJson(path.join(registryDir(stateDir), `${s.name}.json`));
    const remoteAlive = async (pid) => (await ssh(s, `kill -0 ${pid} 2>/dev/null && echo alive`)).stdout.includes("alive");
    if (!(rec?.remote === s.ssh && Number.isInteger(rec.pid) && (await remoteAlive(rec.pid)))) {
      const local = serveScriptOf(s.engine);
      const script = fs.readFileSync(local);
      const dir = "~/.cache/crowdcode";
      const l = launchOf(s, `${dir}/${path.basename(local)}`);
      const envs = Object.entries(l.env).map(([k, v]) => `${k}=${shq(v)}`).join(" ");
      const cmd =
        `mkdir -p ${dir} && chmod 700 ${dir} && cat > ${dir}/${path.basename(local)} && ` +
        `(${envs} setsid nohup ${l.cmd === "bash" || l.cmd.startsWith("~/") ? l.cmd : shq(l.cmd)} ${l.args.map((a) => (a.startsWith("~/") ? a : shq(a))).join(" ")} >> ${dir}/${s.name}.log 2>&1 < /dev/null & echo PID $!)`;
      const r = await ssh(s, cmd, script);
      const pid = Number(/PID (\d+)/.exec(r.stdout)?.[1]);
      if (!r.ok || !pid) {
        throw new Error(`server ${s.name}: could not start it on ${s.ssh}: ${r.stderr.trim() || r.stdout.trim()}`);
      }
      rec = { name: s.name, remote: s.ssh, pid, port: s.port, host: os.hostname(), log: `${s.ssh}:${dir}/${s.name}.log`, started_at: new Date().toISOString(), model: s.model };
    }
    // The tunnel: local port -> the remote machine's loopback. Restarted if it is gone.
    if (!(rec.tunnelPid && pidAlive(rec.tunnelPid))) {
      const t = spawnImpl("ssh", [...s.sshArgs, "-N", "-o", "ExitOnForwardFailure=yes", "-o", "BatchMode=yes", "-L", `127.0.0.1:${s.localPort}:127.0.0.1:${s.port}`, s.ssh], { detached: true, stdio: "ignore" });
      t.unref();
      rec.tunnelPid = t.pid;
    }
    writeFileAtomic(path.join(registryDir(stateDir), `${s.name}.json`), JSON.stringify(rec));
    let lastCheck = Date.now();
    for (;;) {
      if (await answers(s.baseUrl)) {
        return { name: s.name, started: true, seconds: Math.round((Date.now() - started) / 1000) };
      }
      const secs = Math.round((Date.now() - started) / 1000);
      if (Date.now() - lastCheck > 15_000) {
        lastCheck = Date.now();
        if (!(await remoteAlive(rec.pid))) {
          fs.rmSync(path.join(registryDir(stateDir), `${s.name}.json`), { force: true });
          signalGroup(rec.tunnelPid, "SIGTERM");
          const log = await ssh(s, `tail -n 15 ~/.cache/crowdcode/${s.name}.log`);
          throw new Error(`server ${s.name} (${label} on ${s.ssh}) stopped while starting. Last lines of its log:\n${log.stdout}`);
        }
      }
      if (secs > s.startTimeoutSec) {
        throw new Error(`server ${s.name} (${label} on ${s.ssh}) did not answer within ${s.startTimeoutSec} s; log: ${rec.log}`);
      }
      progress?.(s, secs);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  return {
    used,
    /**
     * Run server `name` with another model (hot swap, `/model`): stops it if CrowdCode™
     * started it and no other session uses it, then starts it with `change` ({ model, env,
     * args }) applied. Resolves when it answers.
     */
    async swap(name, change, { graceMs = 20_000 } = {}) {
      const s = servers.find((x) => x.name === name);
      if (!s || s.kind !== "local") {
        throw new Error(`server ${name} is not one CrowdCode™ runs on this computer`);
      }
      await waits.get(name)?.catch(() => {});
      const rec = managedRecord(stateDir, name);
      const samePort = (change.port ?? s.port) === s.port;
      // Ollama serves every model it has: switching models there is only a different name to
      // ask for (and a pull, by bringUp), never a restart, whoever started Ollama.
      const ollamaOnly = s.engine === "ollama" && change.engine === "ollama" && samePort;
      const shared = otherUsers(stateDir, name, sessionDir) > 0;
      if (ollamaOnly) {
        if (s.model !== change.model && ollamaLoadedByUs.has(name)) {
          // The model this session loaded gives its memory back; Ollama keeps running.
          await fetch(`${s.baseUrl.replace(/\/v1$/, "")}/api/generate`, { method: "POST", body: JSON.stringify({ model: s.model, keep_alive: 0 }), signal: AbortSignal.timeout(5000) }).catch(() => {});
          ollamaLoadedByUs.delete(name);
        }
      } else if (shared) {
        // Another session uses the running server: it keeps it, unless the new model needs its port.
        if (samePort) {
          throw new Error("another CrowdCode™ session is using this model server; close it first, or choose a model that runs with another runtime");
        }
      } else if (rec) {
        await stopGroup(rec.pid, graceMs);
        fs.rmSync(path.join(registryDir(stateDir), `${name}.json`), { force: true });
      } else if (samePort && (await answers(s.baseUrl))) {
        throw new Error(`the model server on :${s.port} was not started by CrowdCode™, so CrowdCode™ will not stop it; choose a model that runs with another runtime, or stop that server`);
      }
      Object.assign(s, change);
      if (!used.includes(name)) {
        used.push(name);
        recordUse();
      }
      const p = bringUp(s);
      waits.set(name, p);
      return p;
    },
    /** One more server for this session (the speech model set up during it): started like the others. */
    add(def) {
      if (servers.some((x) => x.name === def.name)) {
        return waits.get(def.name);
      }
      servers.push(def);
      if (!used.includes(def.name)) {
        used.push(def.name);
        recordUse();
      }
      const p = bringUp(def);
      waits.set(def.name, p);
      return p;
    },
    /** Wait for the servers of a role ("coder", "media" or "voice"); { name, started, seconds }[]. */
    ready(role) {
      return Promise.all(servers.filter((s) => s.role === role).map((s) => waits.get(s.name)));
    },
    /**
     * Stop the CrowdCode™-started servers this session used that no other live
     * session uses. Waits up to `graceMs` for each to exit after SIGTERM.
     */
    async stop({ graceMs = 20_000 } = {}) {
      closing = true;
      for (const p of waits.values()) {
        p.catch(() => {}); // a failed start has nothing left to stop
      }
      // A server is spawned and recorded in one step, checked against `closing` just before:
      // any spawned before this point has its record, and is stopped below with the rest.
      // All at once: each gets its stop signal right away (one after another, a second server
      // waited behind the first one's grace period, and the app's quit could end this process
      // before the second one was even asked to stop).
      const stopped = [];
      await Promise.all(used.map(async (name) => {
        const s = servers.find((x) => x.name === name);
        if (otherUsers(stateDir, name, sessionDir) > 0) {
          return;
        }
        if (s?.engine === "ollama" && ollamaLoadedByUs.has(name) && !managedRecord(stateDir, name)) {
          // Someone else's Ollama keeps running; only the memory of the model CrowdCode™ loaded is given back.
          await fetch(`${s.baseUrl.replace(/\/v1$/, "")}/api/generate`, { method: "POST", body: JSON.stringify({ model: servedName(s), keep_alive: 0 }), signal: AbortSignal.timeout(5000) }).catch(() => {});
          stopped.push(`${name} (unloaded ${servedName(s)})`);
          return;
        }
        if (s?.kind === "ssh") {
          if (await stopRemote(s, stateDir, graceMs)) {
            stopped.push(name);
          }
          return;
        }
        const rec = managedRecord(stateDir, name);
        if (!rec) {
          return;
        }
        await stopGroup(rec.pid, graceMs);
        fs.rmSync(path.join(registryDir(stateDir), `${name}.json`), { force: true });
        stopped.push(name);
      }));
      return stopped.sort((a, b) => used.indexOf(a.split(" ")[0]) - used.indexOf(b.split(" ")[0]));
    },
    /** Right now, no waiting (a forced exit): SIGKILL the servers no other session uses. */
    killNow() {
      for (const name of used) {
        if (otherUsers(stateDir, name, sessionDir) > 0) {
          continue;
        }
        const s = servers.find((x) => x.name === name);
        if (s?.kind === "ssh") {
          // No time to wait for SSH: close the tunnel; the next start adopts or stops the remote server.
          const rec = readJson(path.join(registryDir(stateDir), `${name}.json`));
          if (rec?.tunnelPid) {
            signalGroup(rec.tunnelPid, "SIGKILL");
          }
          continue;
        }
        const rec = managedRecord(stateDir, name);
        if (rec) {
          signalGroup(rec.pid, "SIGKILL");
        }
      }
    },
  };
}

/** Quote a value for a POSIX shell. */
export const shq = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;

/** Run a command on a server's machine over SSH (key login, no prompts): { ok, stdout, stderr }. */
export function ssh(s, command, input = null) {
  return new Promise((resolve) => {
    const child = spawn("ssh", [...s.sshArgs, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", s.ssh, command], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("error", (err) => resolve({ ok: false, stdout, stderr: err.message }));
    child.on("close", (code) => resolve({ ok: code === 0, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

/** Stop a CrowdCode™-started server on another machine, and its tunnel. */
async function stopRemote(s, stateDir, graceMs) {
  const file = path.join(registryDir(stateDir), `${s.name}.json`);
  const rec = readJson(file);
  if (!rec || rec.remote !== s.ssh || !Number.isInteger(rec.pid)) {
    return false;
  }
  const tries = Math.max(1, Math.round(graceMs / 500));
  await ssh(s, `kill -TERM -- -${rec.pid} 2>/dev/null; for i in $(seq ${tries}); do kill -0 ${rec.pid} 2>/dev/null || exit 0; sleep 0.5; done; kill -KILL -- -${rec.pid} 2>/dev/null; exit 0`);
  if (rec.tunnelPid) {
    signalGroup(rec.tunnelPid, "SIGTERM");
  }
  fs.rmSync(file, { force: true });
  return true;
}

function signalGroup(pid, sig) {
  if (process.platform === "win32") {
    // Windows has no process groups or graceful signals for console programs: end the
    // server and every process it started together (killing only the first would orphan the rest).
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    // gone
  }
}

async function stopGroup(pid, graceMs) {
  signalGroup(pid, "SIGTERM");
  const end = Date.now() + graceMs;
  while (pidAlive(pid) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (pidAlive(pid)) {
    signalGroup(pid, "SIGKILL");
  }
}

/** `crowdcode servers`: what is configured and whether each answers / was started by CrowdCode™. */
export async function serversStatus({ servers, stateDir }) {
  const rows = [];
  for (const s of servers) {
    const rec = managedRecord(stateDir, s.name);
    const remoteRec = s.kind === "ssh" ? readJson(path.join(registryDir(stateDir), `${s.name}.json`)) : null;
    rows.push({
      name: s.name,
      role: s.role,
      where: s.kind === "url" ? s.baseUrl : s.kind === "ssh" ? `${s.ssh}:${s.port} (tunnel :${s.localPort})` : `this machine :${s.port}`,
      model: s.model ? path.basename(s.model) : "(as served)",
      answers: await answers(s.baseUrl, 1500, s.apiKey),
      managed: Boolean(rec || remoteRec),
      log: (rec ?? remoteRec)?.log ?? null,
    });
  }
  return rows;
}

/** `crowdcode servers stop`: stop CrowdCode™-started servers no live session uses (all of them with `force`). */
export async function stopIdleServers({ servers, stateDir, force = false }) {
  const stopped = [];
  for (const s of servers) {
    if (!force && otherUsers(stateDir, s.name, null) > 0) {
      continue;
    }
    if (s.kind === "ssh") {
      if (await stopRemote(s, stateDir, 20_000)) {
        stopped.push(s.name);
      }
      continue;
    }
    const rec = managedRecord(stateDir, s.name);
    if (rec) {
      await stopGroup(rec.pid, 20_000);
      fs.rmSync(path.join(registryDir(stateDir), `${s.name}.json`), { force: true });
      stopped.push(s.name);
    }
  }
  return stopped;
}

/** Ollama's own pull, its progress to `progress`; throws on its error. */
async function ollamaPull(root, s, progress) {
  const r = await fetch(`${root}/api/pull`, { method: "POST", body: JSON.stringify({ model: s.model, stream: true }) });
  if (!r.ok) {
    throw Object.assign(new Error(await r.text()), { status: r.status });
  }
  let buf = "";
  const t0 = Date.now();
  for await (const chunk of r.body) {
    buf += Buffer.from(chunk).toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let e = null;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.error) {
        throw Object.assign(new Error(String(e.error)), { ollama: true });
      }
      progress?.({ ...s, pulling: e.total ? e.completed / e.total : null }, Math.round((Date.now() - t0) / 1000));
    }
  }
}

let pullWaitsMs = [3_000, 10_000, 20_000, 40_000, 60_000];
/** For tests: how long to wait between pulls. */
export function setPullWaits(ms) {
  pullWaitsMs = ms;
}

/** A pull that failed on the network (Ollama's registry, or the connection to Ollama), not a missing model. */
export function pullRetryable(err) {
  if (err?.status && err.status < 500) {
    return false;
  }
  const text = `${err?.message ?? ""} ${err?.cause?.code ?? ""} ${err?.cause?.message ?? ""}`;
  if (/file does not exist|not found|manifest unknown|pull access denied|unauthorized/i.test(text)) {
    return false;
  }
  return /timed? ?out|timeout|ETIMEDOUT|ECONNRESET|connection reset|connection refused|EOF|max retries|TLS handshake|no such host|network is unreachable|temporary failure|terminated|fetch failed|UND_ERR/i.test(text);
}
