// Installing a model runtime for people who have none: `ccode install vllm` or
// `ccode install llama.cpp` or `ccode install airllm` (and from `ccode setup`). Each goes into
// CrowdCode™'s own folder, never system-wide, and needs no administrator rights.
//
// - vLLM: a Python virtual environment and pip (python3 3.10+). pip's own
//   downloads are not CrowdCode™'s fetch, so Enclawed's host rule is checked
//   for its hosts first (DESIGN.md 8.13).
// - llama.cpp: the prebuilt release from GitHub (ggml-org/llama.cpp) that
//   matches this computer (CUDA up to the driver's version, Metal on newer
//   Macs, Vulkan or CPU otherwise), downloaded through Enclawed's egress
//   guard and checked against the release's SHA-256 before it is unpacked.
// - AirLLM: a Python virtual environment and pip, like vLLM; free (Apache-2.0).
//   It runs models larger than the GPU one layer at a time (slowly).
// - Ollama installs system-wide (administrator rights); CrowdCode™ gives the
//   command instead of running it.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fetchHops } from "./hf.mjs";

export const RUNTIMES_DIR = (home = os.homedir()) => path.join(home, ".local", "share", "crowdcode", "runtimes");
export const PIP_HOSTS = ["pypi.org", "files.pythonhosted.org", "download.pytorch.org"];
export const GITHUB_HOSTS = ["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15_000, ...opts }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
  });

/** The driver's CUDA version from nvidia-smi ("13.2"), or null. */
export async function cudaVersion() {
  const r = await run("nvidia-smi", []);
  return /CUDA Version:\s*([\d.]+)/.exec(r.stdout)?.[1] ?? null;
}

const ver = (v) => v.split(".").map(Number);
const le = (a, b) => {
  const [x, y] = [ver(a), ver(b)];
  return x[0] < y[0] || (x[0] === y[0] && (x[1] ?? 0) <= (y[1] ?? 0));
};

/**
 * The release assets this computer needs: [{ name, url, size, sha256 }] (the build, and
 * the CUDA runtime libraries for a CUDA build). `platform`, `arch`, `cuda`: this computer.
 */
export function pickLlamaAssets(assets, { platform = process.platform, arch = process.arch, cuda = null } = {}) {
  const a = (re) => assets.filter((x) => re.test(x.name));
  const x64 = arch === "x64";
  if (platform === "darwin") {
    return a(new RegExp(`^llama-b\\d+-bin-macos-${arch === "arm64" ? "arm64" : "x64"}\\.tar\\.gz$`)).slice(0, 1);
  }
  if (platform !== "linux") {
    return [];
  }
  if (cuda) {
    const builds = a(new RegExp(`^llama-b\\d+-bin-ubuntu-cuda-([\\d.]+)-${x64 ? "x64" : "arm64"}\\.tar\\.gz$`))
      .map((x) => ({ ...x, cuda: /cuda-([\d.]+)-/.exec(x.name)[1] }))
      .filter((x) => le(x.cuda, cuda))
      .sort((p, q) => (le(p.cuda, q.cuda) ? 1 : -1));
    if (builds.length) {
      const rt = a(new RegExp(`^cudart-llama-b\\d+-bin-ubuntu-cuda-${builds[0].cuda.replace(".", "\\.")}-${x64 ? "x64" : "arm64"}\\.tar\\.gz$`));
      return [builds[0], ...rt.slice(0, 1)];
    }
  }
  return a(new RegExp(`^llama-b\\d+-bin-ubuntu-${cuda ? "vulkan-" : ""}${x64 ? "x64" : "arm64"}\\.tar\\.gz$`)).slice(0, 1);
}

/** Unpack a .tar.gz buffer into `dest` (regular files and directories; nothing outside `dest`). */
export function untarGz(buf, dest) {
  const tar = zlib.gunzipSync(buf);
  let p = 0;
  let longName = null;
  const out = [];
  while (p + 512 <= tar.length) {
    const h = tar.subarray(p, p + 512);
    if (h.every((b) => b === 0)) {
      break;
    }
    const str = (o, n) => h.toString("utf8", o, o + n).replace(/\0.*$/s, "");
    let name = longName ?? (str(345, 155) ? `${str(345, 155)}/${str(0, 100)}` : str(0, 100));
    longName = null;
    const size = parseInt(str(124, 12).trim() || "0", 8);
    const mode = parseInt(str(100, 8).trim() || "644", 8);
    const type = String.fromCharCode(h[156] || 48);
    const body = tar.subarray(p + 512, p + 512 + size);
    p += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    const target = path.resolve(dest, name);
    if (!(target + path.sep).startsWith(path.resolve(dest) + path.sep)) {
      throw new Error(`refusing ${name}: outside the folder`);
    }
    if (type === "5") {
      fs.mkdirSync(target, { recursive: true });
    } else if (type === "0" || type === "\0" || type === "7") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body, { mode: mode & 0o755 });
      out.push(target);
    } else if (type === "2") {
      const link = str(157, 100);
      if (!path.isAbsolute(link) && (path.resolve(path.dirname(target), link) + path.sep).startsWith(path.resolve(dest) + path.sep)) {
        fs.rmSync(target, { force: true });
        fs.symlinkSync(link, target);
      }
    }
  }
  return out;
}

/** Install llama.cpp's prebuilt release; returns the llama-server path. */
export async function installLlamaCpp({ dir = RUNTIMES_DIR(), stdout = process.stdout, fetchImpl = fetch, cuda = undefined, platform = process.platform, arch = process.arch } = {}) {
  const c = cuda === undefined ? await cudaVersion() : cuda;
  const rel = await (await fetchHops("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10", { headers: { accept: "application/vnd.github+json" } }, { fetchImpl })).json();
  let assets = [];
  let tag = null;
  for (const r of rel) {
    const list = (r.assets ?? []).map((x) => ({ name: x.name, url: x.browser_download_url, size: x.size, sha256: String(x.digest ?? "").replace(/^sha256:/, "") || null }));
    assets = pickLlamaAssets(list, { platform, arch, cuda: c });
    if (assets.length) {
      tag = r.tag_name;
      break;
    }
  }
  if (!assets.length) {
    throw new Error(platform === "android" ? "on Android, Termux packages llama.cpp: pkg install llama-cpp (CrowdCode™ finds its llama-server)" : `no prebuilt llama.cpp for ${platform}/${arch}; build it from github.com/ggml-org/llama.cpp`);
  }
  const target = path.join(dir, "llama.cpp", tag);
  fs.mkdirSync(target, { recursive: true });
  for (const a of assets) {
    stdout.write(`downloading ${a.name} (${Math.round(a.size / 1e6)} MB) …\n`);
    const r = await fetchHops(a.url, {}, { fetchImpl });
    if (!r.ok) {
      throw new Error(`downloading ${a.name}: ${r.status}`);
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (a.sha256) {
      const got = createHash("sha256").update(buf).digest("hex");
      if (got !== a.sha256) {
        throw new Error(`${a.name}: checksum mismatch; not installed`);
      }
    }
    untarGz(buf, target);
  }
  const server = findFile(target, "llama-server");
  if (!server) {
    throw new Error("the release has no llama-server");
  }
  fs.chmodSync(server, 0o755);
  // A stable path: <runtimes>/llama.cpp/current -> this release.
  const current = path.join(dir, "llama.cpp", "current");
  fs.rmSync(current, { force: true });
  fs.symlinkSync(tag, current);
  return path.join(current, path.relative(target, server));
}

function findFile(root, name) {
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        stack.push(p);
      } else if (e.name === name) {
        return p;
      }
    }
  }
  return null;
}

/** Run one install step, showing pip's progress on one line; rejects with the end of its errors. */
const step = (stdout) => (cmd, args) =>
  new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let last = "";
    const show = (b) => {
      for (const line of String(b).split("\n")) {
        if (/^(Collecting|Downloading|Installing|Successfully)/.test(line.trim())) {
          last = line.trim().slice(0, 100);
          stdout.write(stdout.isTTY ? `\r\x1b[2K  ${last}` : "");
        }
      }
    };
    let err = "";
    c.stdout.on("data", show);
    c.stderr.on("data", (b) => (err = (err + b).slice(-3000)));
    c.on("error", reject);
    c.on("close", (code) => {
      if (stdout.isTTY) {
        stdout.write("\r\x1b[2K");
      }
      code === 0 ? resolve(last) : reject(new Error(`${path.basename(cmd)} ${args.slice(0, 3).join(" ")} failed:\n${err.trim().split("\n").slice(-8).join("\n")}`));
    });
  });

/** A Python virtual environment at `venv` with `packages` installed by pip; returns its python. */
async function pipInstall({ venv, packages, label, python, stdout }) {
  const v = await run(python, ["-c", "import sys, venv; print('%d.%d' % sys.version_info[:2])"]);
  if (!v.ok) {
    throw new Error(`${python} with its venv module is needed (Ubuntu: sudo apt install python3-venv)`);
  }
  if (!le("3.10", v.stdout.trim())) {
    throw new Error(`${label} needs Python 3.10 or newer; ${python} is ${v.stdout.trim()}`);
  }
  const run1 = step(stdout);
  fs.mkdirSync(path.dirname(venv), { recursive: true });
  const py = path.join(venv, "bin", "python");
  if (!fs.existsSync(py)) {
    stdout.write(`creating ${venv} …\n`);
    await run1(python, ["-m", "venv", venv]);
  }
  stdout.write(`installing ${label} (several GB; a few minutes) …\n`);
  await run1(py, ["-m", "pip", "install", "--upgrade", "pip"]);
  await run1(py, ["-m", "pip", "install", ...packages]);
  return py;
}

/** Install vLLM into its own virtual environment; returns the vllm path. Output streamed briefly. */
export async function installVllm({ dir = path.join(os.homedir(), "crowdcode-vllm"), stdout = process.stdout, python = "python3" } = {}) {
  const venv = path.join(dir, ".venv");
  await pipInstall({ venv, packages: ["vllm"], label: "vLLM", python, stdout });
  const bin = path.join(venv, "bin", "vllm");
  if (!fs.existsSync(bin)) {
    throw new Error("vLLM installed, but its vllm program is missing");
  }
  return bin;
}

/**
 * Install AirLLM (github.com/lyogavin/airllm, Apache-2.0: free) into its own virtual
 * environment under CrowdCode™'s runtimes folder; returns its python (servers.mjs
 * AIRLLM_PYTHON). bitsandbytes gives its 4-bit and 8-bit compression (NVIDIA).
 */
export async function installAirllm({ dir = RUNTIMES_DIR(), stdout = process.stdout, python = "python3", nvidia = true } = {}) {
  const venv = path.join(dir, "airllm", "venv");
  const py = await pipInstall({ venv, packages: ["airllm", ...(nvidia ? ["bitsandbytes"] : [])], label: "AirLLM", python, stdout });
  const check = await run(py, ["-c", "import airllm, transformers; print(transformers.__version__)"], { timeout: 120_000 });
  if (!check.ok) {
    throw new Error(`AirLLM installed, but it does not load: ${check.stderr.trim().split("\n").slice(-3).join(" ")}`);
  }
  return py;
}

export const OLLAMA_INSTALL = process.platform === "android" ? "pkg install ollama" : process.platform === "darwin" ? "download it from https://ollama.com/download" : "curl -fsSL https://ollama.com/install.sh | sh   (asks for your password: it installs system-wide)";
