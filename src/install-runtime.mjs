// Installing a model runtime for people who have none: `ccode install vllm` or
// `ccode install llama.cpp` or `ccode install airllm` (and from `ccode setup`). Each goes into
// CrowdCode™'s own folder, never system-wide, and needs no administrator rights.
//
// - vLLM: a Python virtual environment and pip (python3 3.10+, with its headers, which
//   vLLM's Triton compiles with; without them, CrowdCode™'s own Python from
//   python-build-standalone, no sudo). pip's own
//   downloads are not CrowdCode™'s fetch, so Enclawed's host rule is checked
//   for its hosts first (DESIGN.md 8.13).
// - llama.cpp: the prebuilt release from GitHub (ggml-org/llama.cpp) that
//   matches this computer (CUDA up to the driver's version, Metal on newer
//   Macs, Vulkan or CPU otherwise), downloaded through Enclawed's egress
//   guard and checked against the release's SHA-256 before it is unpacked.
// - AirLLM: a Python virtual environment and pip, like vLLM; free (Apache-2.0).
//   It runs models larger than the GPU one layer at a time (slowly).
// - The training environment (`ccode install trainer`): CrowdCode™'s own CPython and uv,
//   PyTorch for this computer and pinned training libraries (installTrainer below).
// - Ollama installs system-wide (administrator rights); CrowdCode™ gives the
//   command instead of running it.

import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fetchHops } from "./hf.mjs";
import { nvidiaSmi } from "./hardware.mjs";

export const RUNTIMES_DIR = (home = os.homedir()) => path.join(home, ".local", "share", "crowdcode", "runtimes");
export const PIP_HOSTS = ["pypi.org", "files.pythonhosted.org", "download.pytorch.org"];
export const GITHUB_HOSTS = ["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15_000, ...opts }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
  });

/** The driver's CUDA version from nvidia-smi ("13.2"), or null. */
export async function cudaVersion() {
  const r = await run(nvidiaSmi(), []);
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
      .sort((p, q) => (le(p.cuda, q.cuda) ? 1 : -1));
    // The newest build up to the driver's version; else, CUDA's minor-version
    // compatibility: a driver runs any build of its major version with that build's own
    // runtime libraries (the cudart archive). Only arm64 DGX Spark/Thor drivers (13.0)
    // meet this today: the only arm64 CUDA build is 13.5, and Vulkan does not work there.
    const major = (v) => ver(v)[0];
    const pick = builds.find((x) => le(x.cuda, cuda)) ?? [...builds].reverse().find((x) => major(x.cuda) === major(cuda));
    if (pick) {
      const rt = a(new RegExp(`^cudart-llama-b\\d+-bin-ubuntu-cuda-${pick.cuda.replace(".", "\\.")}-${x64 ? "x64" : "arm64"}\\.tar\\.gz$`));
      return [pick, ...rt.slice(0, 1)];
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
      // A link may come before any file of its folder (python-build-standalone: bin/2to3).
      const link = str(157, 100);
      if (!path.isAbsolute(link) && (path.resolve(path.dirname(target), link) + path.sep).startsWith(path.resolve(dest) + path.sep)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.rmSync(target, { force: true });
        fs.symlinkSync(link, target);
      }
    } else if (type === "1") {
      // A hard link: names an entry of the same archive, by its path from the archive's root.
      const from = path.resolve(dest, str(157, 100));
      if (!(from + path.sep).startsWith(path.resolve(dest) + path.sep)) {
        throw new Error(`refusing ${name}: links outside the folder`);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.rmSync(target, { force: true });
      fs.copyFileSync(from, target);
      fs.chmodSync(target, fs.statSync(from).mode & 0o755);
      out.push(target);
    }
  }
  return out;
}

/**
 * Download release asset `a` ({ name, url, size }) into memory, reporting its bytes as they
 * come: onProgress({ done, total, file, rate }). Returns the Buffer.
 */
async function fetchAsset(a, { fetchImpl = fetch, onProgress = null } = {}) {
  const r = await fetchHops(a.url, {}, { fetchImpl });
  if (!r.ok) {
    throw new Error(`downloading ${a.name}: ${r.status}`);
  }
  if (!onProgress || !r.body) {
    return Buffer.from(await r.arrayBuffer());
  }
  const total = Number(r.headers?.get?.("content-length")) || a.size || 0;
  const parts = [];
  let done = 0;
  let last = 0;
  const t0 = Date.now();
  for await (const chunk of r.body) {
    parts.push(Buffer.from(chunk));
    done += chunk.length;
    if (Date.now() - last > 400) {
      last = Date.now();
      onProgress({ done, total, file: a.name, rate: done / Math.max(0.5, (Date.now() - t0) / 1000) });
    }
  }
  onProgress({ done, total: total || done, file: a.name, rate: done / Math.max(0.5, (Date.now() - t0) / 1000) });
  return Buffer.concat(parts);
}

/** Install llama.cpp's prebuilt release; returns the llama-server path. onProgress: its download's bytes. */
export async function installLlamaCpp({ dir = RUNTIMES_DIR(), stdout = process.stdout, fetchImpl = fetch, cuda = undefined, platform = process.platform, arch = process.arch, ask = null, onProgress = null } = {}) {
  const c = cuda === undefined ? await cudaVersion() : cuda;
  const rel = await (await fetchHops("https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10", { headers: { accept: "application/vnd.github+json" } }, { fetchImpl })).json();
  let assets = [];
  for (const r of rel) {
    const list = (r.assets ?? []).map((x) => ({ name: x.name, url: x.browser_download_url, size: x.size, sha256: String(x.digest ?? "").replace(/^sha256:/, "") || null }));
    assets = pickLlamaAssets(list, { platform, arch, cuda: c });
    if (assets.length) {
      break;
    }
  }
  if (!assets.length) {
    throw new Error(platform === "android" ? "on Android, Termux packages llama.cpp: pkg install llama-cpp (CrowdCode™ finds its llama-server)" : `no prebuilt llama.cpp for ${platform}/${arch}; build it from github.com/ggml-org/llama.cpp`);
  }
  // One folder per build (a CUDA and a Vulkan build of one release do not mix).
  const build = assets[0].name.replace(/\.(tar\.gz|zip)$/, "");
  const target = path.join(dir, "llama.cpp", build);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const extra = [];
  for (const a of assets) {
    stdout.write(`downloading ${a.name} (${Math.round(a.size / 1e6)} MB) …\n`);
    const buf = await fetchAsset(a, { fetchImpl, onProgress });
    if (a.sha256) {
      const got = createHash("sha256").update(buf).digest("hex");
      if (got !== a.sha256) {
        throw new Error(`${a.name}: checksum mismatch; not installed`);
      }
    }
    const files = untarGz(buf, target);
    if (a !== assets[0]) {
      extra.push(...files);
    }
  }
  const server = findFile(target, "llama-server");
  if (!server) {
    throw new Error("the release has no llama-server");
  }
  // The CUDA runtime archive unpacks into a folder of its own, but llama.cpp loads its
  // libraries only from its own folder ($ORIGIN): they go next to llama-server.
  for (const f of extra) {
    fs.renameSync(f, path.join(path.dirname(server), path.basename(f)));
  }
  fs.chmodSync(server, 0o755);
  // System libraries a minimal system lacks (libgomp on WSL and in containers): next to llama-server.
  await ensureLibs(server, { platform, ask, say: (t) => stdout.write(`  ${t}\n`) });
  // A stable path: <runtimes>/llama.cpp/current -> this release.
  const current = path.join(dir, "llama.cpp", "current");
  fs.rmSync(current, { force: true });
  fs.symlinkSync(build, current);
  return path.join(current, path.relative(target, server));
}

/**
 * System libraries llama.cpp's Linux builds need that a minimal system (WSL, a container,
 * a fresh Ubuntu) may lack, with the Debian/Ubuntu package that has each.
 */
const LIB_PACKAGES = { "libgomp.so.1": "libgomp1", "libvulkan.so.1": "libvulkan1", "libstdc++.so.6": "libstdc++6", "libgcc_s.so.1": "libgcc-s1" };

/** The same libraries' packages under each Linux package manager. */
const PM_PACKAGES = {
  "apt-get": LIB_PACKAGES,
  dnf: { "libgomp.so.1": "libgomp", "libvulkan.so.1": "vulkan-loader", "libstdc++.so.6": "libstdc++", "libgcc_s.so.1": "libgcc" },
  yum: { "libgomp.so.1": "libgomp", "libvulkan.so.1": "vulkan-loader", "libstdc++.so.6": "libstdc++", "libgcc_s.so.1": "libgcc" },
  zypper: { "libgomp.so.1": "libgomp1", "libvulkan.so.1": "libvulkan1", "libstdc++.so.6": "libstdc++6", "libgcc_s.so.1": "libgcc_s1" },
  pacman: { "libgomp.so.1": "gcc-libs", "libvulkan.so.1": "vulkan-icd-loader", "libstdc++.so.6": "gcc-libs", "libgcc_s.so.1": "gcc-libs" },
  apk: { "libgomp.so.1": "libgomp", "libvulkan.so.1": "vulkan-loader", "libstdc++.so.6": "libstdc++", "libgcc_s.so.1": "libgcc" },
};

const onPathFile = (name) => String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, name)).find((f) => fs.existsSync(f)) ?? null;

/**
 * How to install `libs` system-wide on this Linux: { pm, packages, cmd, args } with the
 * administrator prompt it needs (pkexec, a window, when there is a desktop and no terminal;
 * sudo in a terminal), or null when there is no known package manager.
 */
export function systemInstallPlan(libs, { which = onPathFile, tty = Boolean(process.stdin.isTTY), desktop = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) } = {}) {
  const pm = ["apt-get", "dnf", "yum", "zypper", "pacman", "apk"].find((p) => which(p));
  if (!pm) {
    return null;
  }
  const packages = [...new Set(libs.map((l) => PM_PACKAGES[pm][l]).filter(Boolean))];
  if (!packages.length) {
    return null;
  }
  const install = { "apt-get": ["install", "-y"], dnf: ["install", "-y"], yum: ["install", "-y"], zypper: ["--non-interactive", "install"], pacman: ["-S", "--noconfirm", "--needed"], apk: ["add"] }[pm];
  const root = typeof process.getuid === "function" && process.getuid() === 0;
  const elevate = root ? null : !tty && desktop && which("pkexec") ? "pkexec" : which("sudo") ? "sudo" : which("pkexec") ? "pkexec" : null;
  if (!root && !elevate) {
    return null;
  }
  const cmd = root ? pm : elevate;
  const args = root ? [...install, ...packages] : [pm, ...install, ...packages];
  return { pm, packages, cmd, args, elevate };
}

/** The shared libraries `bin` needs that this system cannot find (ldd), or [] (not Linux, or no ldd). */
export function missingLibs(bin, { platform = process.platform, run = (f) => spawnSyncLdd(f) } = {}) {
  if (platform !== "linux") {
    return [];
  }
  const out = run(bin);
  return [...String(out ?? "").matchAll(/^\s*(\S+)\s+=>\s+not found/gm)].map((m) => m[1]);
}

function spawnSyncLdd(file) {
  try {
    return execFileSync("ldd", [file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
  } catch (err) {
    return `${err.stdout ?? ""}`;
  }
}

/**
 * Put what `bin` lacks next to it, with no sudo: llama.cpp's builds load libraries from their own
 * folder ($ORIGIN), so the library files from the distribution's own package (apt-get download,
 * then unpacked: nothing is installed system-wide) are copied there. Checked again after.
 * Returns the libraries added; throws in plain words when one cannot be had.
 */
export async function ensureLibs(bin, { platform = process.platform, run, fetchLib = aptLib, say = () => {}, ask = null, plan = systemInstallPlan, runInstall = runSystemInstall } = {}) {
  const missing = missingLibs(bin, { platform, ...(run ? { run } : {}) });
  if (!missing.length) {
    return [];
  }
  const added = [];
  for (const lib of missing) {
    const pkg = LIB_PACKAGES[lib];
    if (!pkg) {
      continue;
    }
    say(`llama.cpp needs ${lib}, which this system does not have: getting it from the ${pkg} package (into llama.cpp's own folder, nothing system-wide)`);
    for (const f of fetchLib(pkg, lib)) {
      fs.copyFileSync(f, path.join(path.dirname(fs.realpathSync(bin)), path.basename(f)));
    }
    added.push(lib);
  }
  let still = missingLibs(bin, { platform, ...(run ? { run } : {}) });
  if (still.length && ask) {
    // Not to be had without administrator rights: the person is asked, and the system's own
    // package manager installs it (it asks for their password itself). Checked again after.
    const p = plan(still);
    if (p && (await ask(`llama.cpp needs ${still.join(", ")}, which this system lacks. Install ${p.packages.join(", ")} now with ${p.pm}${p.elevate ? ` (${p.elevate} asks for your password)` : ""}?`))) {
      say(`installing ${p.packages.join(", ")} with ${p.pm} …`);
      const code = await runInstall(p);
      say(code === 0 ? `${p.packages.join(", ")} installed` : `${p.pm} stopped with code ${code}`);
      still = missingLibs(bin, { platform, ...(run ? { run } : {}) });
      added.push(...missing.filter((l) => !still.includes(l) && !added.includes(l)));
    }
  }
  if (still.length) {
    throw new Error(`llama.cpp cannot start: this system lacks ${still.join(", ")}${still.some((l) => LIB_PACKAGES[l]) ? ` (the ${still.map((l) => LIB_PACKAGES[l]).filter(Boolean).join(", ")} package)` : ""}, and CrowdCode™ could not get ${still.length > 1 ? "them" : "it"} without administrator rights on this system`);
  }
  return added;
}

/** Run a system install plan with the terminal attached (sudo's password prompt) or pkexec's window; its exit code. */
export function runSystemInstall(p) {
  return new Promise((resolve) => {
    const child = spawn(p.cmd, p.args, { stdio: process.stdin.isTTY ? "inherit" : "ignore" });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** A library's files from a Debian/Ubuntu package, unpacked in a temporary folder (apt-get download needs no sudo). */
function aptLib(pkg, lib) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crowdcode-lib-"));
  try {
    execFileSync("apt-get", ["download", pkg], { cwd: tmp, stdio: "ignore", timeout: 120_000 });
    const deb = fs.readdirSync(tmp).find((f) => f.endsWith(".deb"));
    if (!deb) {
      return [];
    }
    execFileSync("dpkg-deb", ["-x", path.join(tmp, deb), path.join(tmp, "x")], { stdio: "ignore", timeout: 120_000 });
    const found = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          walk(p);
        } else if (e.name.startsWith(lib)) {
          found.push(fs.realpathSync(p) === p ? p : fs.realpathSync(p));
        }
      }
    };
    walk(path.join(tmp, "x"));
    // Copied out before the temporary folder goes: the real file under the library's own name.
    const keep = fs.mkdtempSync(path.join(os.tmpdir(), "crowdcode-lib-keep-"));
    const real = found.find((f) => fs.statSync(f).isFile());
    if (!real) {
      return [];
    }
    const dest = path.join(keep, lib);
    fs.copyFileSync(real, dest);
    return [dest];
  } catch {
    return [];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Whether `bin` is CrowdCode™'s own llama.cpp (in its runtimes folder), which it may replace. */
export function ownLlamaBuild(bin, dir = RUNTIMES_DIR()) {
  try {
    return fs.realpathSync(bin).startsWith(fs.realpathSync(path.join(dir, "llama.cpp")) + path.sep);
  } catch {
    return false;
  }
}

/** Whether the llama-server at `bin` is from a CUDA build of llama.cpp (its folder's name, or its CUDA library next to it). */
export function isCudaBuild(bin) {
  try {
    const real = fs.realpathSync(bin);
    return /-cuda-/.test(real) || fs.readdirSync(path.dirname(real)).some((f) => /^libggml-cuda/.test(f));
  } catch {
    return false;
  }
}

/** The environment llama-server runs with: on WSL, the folder of its GPU driver (libcuda) too. */
export function llamaEnv(env = process.env) {
  if (!fs.existsSync("/usr/lib/wsl/lib/libcuda.so.1")) {
    return env;
  }
  const base = env.LD_LIBRARY_PATH ?? "";
  return base.split(":").includes("/usr/lib/wsl/lib") ? env : { ...env, LD_LIBRARY_PATH: ["/usr/lib/wsl/lib", base].filter(Boolean).join(":") };
}

/** Whether llama-server at `bin` can use a CUDA GPU: llama.cpp's own answer (--list-devices). */
export function llamaSeesCuda(bin, { exec = execFile } = {}) {
  return new Promise((resolve) => {
    exec(bin, ["--list-devices"], { timeout: 60_000, env: llamaEnv(), encoding: "utf8" }, (err, out, errOut) => resolve(/^\s*CUDA\d+:/m.test(`${out ?? ""}${errOut ?? ""}`)));
  });
}

/** The libraries llama.cpp's CUDA part needs that cannot be found (ldd of libggml-cuda.so), or []. */
export async function cudaLibsMissing(bin) {
  try {
    const lib = path.join(path.dirname(fs.realpathSync(bin)), "libggml-cuda.so");
    return fs.existsSync(lib) ? missingLibs(lib) : ["libggml-cuda.so"];
  } catch {
    return [];
  }
}

/**
 * The CUDA runtime libraries (libcudart, libcublas) left in the runtime archive's own folder by an
 * install from before 1.0.8: copied next to llama-server, where llama.cpp loads them from. True when any was.
 */
export function repairCudaLibs(bin) {
  const here = path.dirname(fs.realpathSync(bin));
  const root = path.dirname(here);
  let moved = false;
  const walk = (d, depth = 0) => {
    if (depth > 2) {
      return;
    }
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && p !== here) {
        walk(p, depth + 1);
      } else if (e.isFile() && /^lib(cudart|cublas|cublasLt)\.so/.test(e.name) && !fs.existsSync(path.join(here, e.name))) {
        fs.copyFileSync(p, path.join(here, e.name));
        moved = true;
      }
    }
  };
  try {
    walk(root);
  } catch {
    // nothing to repair
  }
  return moved;
}

/** Whether the llama-server at `bin` is from llama.cpp's Vulkan build (its folder's name says so). */
export function vulkanBuild(bin) {
  try {
    return /-vulkan-/.test(fs.realpathSync(bin));
  } catch {
    return false;
  }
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
const step = (stdout) => (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    let last = "";
    const show = (b) => {
      for (const line of String(b).split("\n")) {
        if (/^(Collecting|Downloading|Installing|Successfully)/.test(line.trim())) {
          last = line.trim().slice(0, 100);
          stdout.write(stdout.isTTY ? `\r\x1b[2K  ${last}` : "");
          // A caller that shows progress elsewhere (the app's page) gets each line.
          stdout.onStepLine?.(last);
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

/**
 * Whether `python` has its C headers (Python.h). vLLM's Triton compiles a small C helper
 * with them the first time a model starts; Ubuntu's own Python has them only with the
 * python3-dev package (sudo), so without it vLLM installs and then does not start.
 */
export async function hasPythonHeaders(python) {
  const r = await run(python, ["-c", "import os, sysconfig; print(os.path.exists(os.path.join(sysconfig.get_paths()['include'], 'Python.h')))"]);
  return r.ok && r.stdout.trim() === "True";
}

const PY_TRIPLES = { "linux-arm64": "aarch64-unknown-linux-gnu", "linux-x64": "x86_64-unknown-linux-gnu", "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin" };

/** The python-build-standalone asset for this computer: CPython 3.12, the newest patch release. */
export function pickPythonAsset(assets, { platform = process.platform, arch = process.arch, minor = "3.12" } = {}) {
  const triple = PY_TRIPLES[`${platform}-${arch}`];
  if (!triple) {
    return null;
  }
  const re = new RegExp(`^cpython-${minor.replace(".", "\\.")}\\.(\\d+)\\+\\d+-${triple}-install_only\\.tar\\.gz$`);
  return assets.filter((a) => re.test(a.name)).sort((a, b) => Number(re.exec(b.name)[1]) - Number(re.exec(a.name)[1]))[0] ?? null;
}

/**
 * A Python of CrowdCode™'s own, with its headers and venv module, in the runtimes folder:
 * python-build-standalone's CPython 3.12 (github.com/astral-sh/python-build-standalone,
 * the build uv uses), checked against the release's SHA-256. No administrator rights.
 * Returns its python3 path.
 */
export async function installPython({ dir = RUNTIMES_DIR(), stdout = process.stdout, fetchImpl = fetch, platform = process.platform, arch = process.arch, onProgress = null, purpose = "for vLLM" } = {}) {
  const rel = await (await fetchHops("https://api.github.com/repos/astral-sh/python-build-standalone/releases?per_page=3", { headers: { accept: "application/vnd.github+json" } }, { fetchImpl })).json();
  let a = null;
  for (const r of rel) {
    a = pickPythonAsset((r.assets ?? []).map((x) => ({ name: x.name, url: x.browser_download_url, size: x.size, sha256: String(x.digest ?? "").replace(/^sha256:/, "") || null })), { platform, arch });
    if (a) {
      break;
    }
  }
  if (!a) {
    throw new Error(`no prebuilt Python for ${platform}/${arch}; install Python 3.10+ with its headers (Ubuntu: python3-dev)`);
  }
  stdout.write(`downloading ${a.name} (${Math.round(a.size / 1e6)} MB): a Python with its headers, ${purpose} …\n`);
  const buf = await fetchAsset(a, { fetchImpl, onProgress });
  if (!a.sha256 || createHash("sha256").update(buf).digest("hex") !== a.sha256) {
    throw new Error(`${a.name}: checksum ${a.sha256 ? "mismatch" : "missing"}; not installed`);
  }
  const build = a.name.replace(/\.tar\.gz$/, "");
  const target = path.join(dir, "python", build);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  untarGz(buf, target);
  const py = path.join(target, "python", "bin", "python3");
  if (!fs.existsSync(py)) {
    throw new Error(`${a.name} has no python/bin/python3`);
  }
  const current = path.join(dir, "python", "current");
  fs.rmSync(current, { force: true });
  fs.symlinkSync(build, current);
  return path.join(current, "python", "bin", "python3");
}

/**
 * A Python virtual environment at `venv` with `packages` installed by pip; returns its
 * python. `headers`: the packages compile C at run time (vLLM's Triton), so the venv's
 * Python needs its headers: when `python` has none, CrowdCode™'s own Python is installed
 * (`getPython`), and an earlier venv made from a Python without them is made again.
 */
async function pipInstall({ venv, packages, label, python, stdout, headers = false, runtimes = RUNTIMES_DIR(), getPython = () => installPython({ dir: runtimes, stdout }) }) {
  const py = path.join(venv, "bin", "python");
  if (headers && fs.existsSync(py) && !(await hasPythonHeaders(py))) {
    stdout.write(`${venv} was made from a Python without its headers, which ${label} needs to start: making it again …\n`);
    fs.rmSync(venv, { recursive: true, force: true });
  }
  if (headers && !fs.existsSync(py) && !(await hasPythonHeaders(python))) {
    const own = path.join(runtimes, "python", "current", "python", "bin", "python3");
    python = fs.existsSync(own) && (await hasPythonHeaders(own)) ? own : await getPython();
  }
  const v = await run(python, ["-c", "import sys, venv; print('%d.%d' % sys.version_info[:2])"]);
  if (!v.ok) {
    throw new Error(`${python} with its venv module is needed (Ubuntu: sudo apt install python3-venv)`);
  }
  if (!le("3.10", v.stdout.trim())) {
    throw new Error(`${label} needs Python 3.10 or newer; ${python} is ${v.stdout.trim()}`);
  }
  const run1 = step(stdout);
  fs.mkdirSync(path.dirname(venv), { recursive: true });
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
export async function installVllm({ dir = path.join(os.homedir(), "crowdcode-vllm"), stdout = process.stdout, python = "python3", getPython, runtimes = RUNTIMES_DIR() } = {}) {
  const venv = path.join(dir, ".venv");
  await pipInstall({ venv, packages: ["vllm"], label: "vLLM", python, stdout, headers: true, runtimes, ...(getPython ? { getPython } : {}) });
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

// ---------------------------------------------------------------- the training environment

/**
 * CrowdCode™'s own training environment (`ccode install trainer`): the Python the gradient
 * step runs in (scripts/crowdcode-train.py), in <runtimes>/trainer, never the person's or
 * vLLM's. CrowdCode™'s own CPython (python-build-standalone, checksummed), uv (its GitHub
 * release, checksummed) to make the environment and install pinned versions: PyTorch built
 * for this computer (CUDA on NVIDIA, ROCm on AMD, Metal-capable on Apple silicon, CPU
 * otherwise), transformers, safetensors, accelerate; bitsandbytes on NVIDIA (the 4-bit
 * tier); mlx-lm on Apple silicon (its own tier). uv's cache and settings stay in that
 * folder too (the person's uv configuration is ignored).
 */
export const TRAINER_PINS = { uv: "0.14.0", torch: "2.16.0", transformers: "5.27.1", safetensors: "0.8.0", accelerate: "1.16.0", bitsandbytes: "0.51.0", mlx: "0.33.0", "mlx-lm": "0.32.2" };
/** PyTorch's CUDA builds, newest first: the pinned release's, and an older pinned release for CUDA 12 drivers. */
export const TORCH_CUDA = [
  { cuda: "13.5", index: "cu135", torch: "2.16.0" },
  { cuda: "13.4", index: "cu134", torch: "2.16.0" },
  { cuda: "13.2", index: "cu132", torch: "2.16.0" },
  { cuda: "12.6", index: "cu126", torch: "2.14.0" },
];
export const TORCH_ROCM = { index: "rocm10.2", torch: "2.16.0" };
const TORCH_INDEX = "https://download.pytorch.org/whl";

export const trainerDir = (dir = RUNTIMES_DIR()) => path.join(dir, "trainer");
/** The training environment's python (it may not exist). */
export const trainerPython = (dir = RUNTIMES_DIR()) => path.join(trainerDir(dir), "venv", "bin", "python");
/** What `ccode install trainer` recorded: { kind, torch, index, pins, installed } or null. */
export function trainerInfo(dir = RUNTIMES_DIR()) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(trainerDir(dir), "crowdcode-trainer.json"), "utf8"));
    return fs.existsSync(trainerPython(dir)) ? info : null;
  } catch {
    return null;
  }
}

/**
 * What the training environment holds on this computer: { kind: "cuda"|"rocm"|"cpu"|"mps",
 * torch, index (PyTorch's package index, null: PyPI), packages, note }. `accelerator` as
 * hardware.mjs says; `cuda`: the driver's CUDA version (nvidia-smi).
 */
export function trainerPlan({ platform = process.platform, arch = process.arch, accelerator = "cpu", cuda = null } = {}) {
  const P = TRAINER_PINS;
  const rest = [`transformers==${P.transformers}`, `safetensors==${P.safetensors}`, `accelerate==${P.accelerate}`];
  if (platform === "darwin") {
    if (arch !== "arm64") {
      throw new Error("PyTorch has no build for Intel Macs any more: train on another computer (ccode train --on NAME)");
    }
    return { kind: "mps", torch: P.torch, index: null, packages: [...rest, `mlx==${P.mlx}`, `mlx-lm==${P["mlx-lm"]}`], note: "Apple silicon: PyTorch with Metal, and MLX" };
  }
  if (platform !== "linux" || !["x64", "arm64"].includes(arch)) {
    throw new Error(`no training environment for ${platform}/${arch} yet`);
  }
  if (accelerator === "nvidia" && cuda) {
    const major = (v) => ver(v)[0];
    // The newest build of the driver's major version up to its CUDA; else the oldest of that major version (CUDA's
    // minor-version compatibility: a DGX Spark's 13.0 driver runs 13.2 builds, and an older major version's build
    // lacks its GPU's kernels); else the newest older build.
    const same = TORCH_CUDA.filter((x) => major(x.cuda) === major(cuda));
    const b = same.find((x) => le(x.cuda, cuda)) ?? same.at(-1) ?? TORCH_CUDA.find((x) => le(x.cuda, cuda));
    if (b) {
      return { kind: "cuda", torch: b.torch, index: `${TORCH_INDEX}/${b.index}`, packages: [...rest, `bitsandbytes==${P.bitsandbytes}`], note: `NVIDIA, CUDA ${b.cuda} build (driver: CUDA ${cuda})` };
    }
    return { kind: "cpu", torch: P.torch, index: `${TORCH_INDEX}/cpu`, packages: rest, note: `this NVIDIA driver (CUDA ${cuda}) is older than any PyTorch build: update it to train on the GPU; the CPU for now` };
  }
  if (accelerator === "amd" && arch === "x64") {
    return { kind: "rocm", torch: TORCH_ROCM.torch, index: `${TORCH_INDEX}/${TORCH_ROCM.index}`, packages: rest, note: `AMD, ROCm build (${TORCH_ROCM.index})` };
  }
  return { kind: "cpu", torch: P.torch, index: `${TORCH_INDEX}/cpu`, packages: rest, note: "no GPU PyTorch uses here: the CPU" };
}

const UV_TRIPLES = { "linux-arm64": "aarch64-unknown-linux-gnu", "linux-x64": "x86_64-unknown-linux-gnu", "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin" };

/** uv's release asset for this computer, or null. */
export function pickUvAsset(assets, { platform = process.platform, arch = process.arch } = {}) {
  const triple = UV_TRIPLES[`${platform}-${arch}`];
  return triple ? (assets.find((a) => a.name === `uv-${triple}.tar.gz`) ?? null) : null;
}

/** uv (github.com/astral-sh/uv, the pinned release), checked against the release's SHA-256; returns its path. */
export async function installUv({ dir = RUNTIMES_DIR(), stdout = process.stdout, fetchImpl = fetch, platform = process.platform, arch = process.arch, version = TRAINER_PINS.uv } = {}) {
  const target = path.join(dir, "uv", version);
  const triple = UV_TRIPLES[`${platform}-${arch}`];
  const bin = path.join(target, `uv-${triple}`, "uv");
  if (triple && fs.existsSync(bin)) {
    return bin;
  }
  const rel = await (await fetchHops(`https://api.github.com/repos/astral-sh/uv/releases/tags/${version}`, { headers: { accept: "application/vnd.github+json" } }, { fetchImpl })).json();
  const a = pickUvAsset((rel.assets ?? []).map((x) => ({ name: x.name, url: x.browser_download_url, size: x.size, sha256: String(x.digest ?? "").replace(/^sha256:/, "") || null })), { platform, arch });
  if (!a) {
    throw new Error(`no uv ${version} for ${platform}/${arch}`);
  }
  stdout.write(`downloading ${a.name} (${Math.round(a.size / 1e6)} MB): uv, which installs the training environment …\n`);
  const r = await fetchHops(a.url, {}, { fetchImpl });
  if (!r.ok) {
    throw new Error(`downloading ${a.name}: ${r.status}`);
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (!a.sha256 || createHash("sha256").update(buf).digest("hex") !== a.sha256) {
    throw new Error(`${a.name}: checksum ${a.sha256 ? "mismatch" : "missing"}; not installed`);
  }
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  untarGz(buf, target);
  if (!fs.existsSync(bin)) {
    throw new Error(`${a.name} has no uv program`);
  }
  fs.chmodSync(bin, 0o755);
  return bin;
}

/** What the environment's PyTorch sees: { torch, cuda, hip, gpu, mps, bnb, mlx } (checked after installing, and by doctor). */
export const TRAINER_CHECK = `import json, importlib.util as u, torch, transformers, safetensors
g = torch.cuda.is_available()
def metal():
    try:
        import mlx.core as mx
        return bool(mx.metal.is_available())
    except Exception:
        return False
print(json.dumps({"torch": torch.__version__, "transformers": transformers.__version__, "cuda": torch.version.cuda, "hip": getattr(torch.version, "hip", None), "gpu": torch.cuda.get_device_name(0) if g else None, "mps": bool(getattr(torch.backends, "mps", None) and torch.backends.mps.is_available()), "bnb": u.find_spec("bitsandbytes") is not None, "mlx": u.find_spec("mlx_lm") is not None, "metal": metal() if u.find_spec("mlx") else False}))`;

/**
 * Install the training environment; returns { python, kind, check }. `accelerator` and `cuda`:
 * this computer (detected when not given). `getPython`, `getUv`, `runStep`: for tests.
 */
export async function installTrainer({ dir = RUNTIMES_DIR(), stdout = process.stdout, fetchImpl = fetch, platform = process.platform, arch = process.arch, accelerator = undefined, cuda = undefined, getPython = null, getUv = null, runStep = null } = {}) {
  if (accelerator === undefined) {
    const { detectHardware } = await import("./hardware.mjs");
    accelerator = (await detectHardware()).accelerator;
  }
  const c = cuda === undefined && accelerator === "nvidia" ? await cudaVersion() : (cuda ?? null);
  const plan = trainerPlan({ platform, arch, accelerator, cuda: c });
  stdout.write(`the training environment: ${plan.note}; PyTorch ${plan.torch}, transformers ${TRAINER_PINS.transformers} (several GB; a few minutes)\n`);
  const own = path.join(dir, "python", "current", "python", "bin", "python3");
  const python = fs.existsSync(own) ? own : await (getPython ?? (() => installPython({ dir, stdout, fetchImpl, platform, arch, purpose: "for training" })))();
  const uv = await (getUv ?? (() => installUv({ dir, stdout, fetchImpl, platform, arch })))();
  const root = trainerDir(dir);
  const venv = path.join(root, "venv");
  const py = path.join(venv, "bin", "python");
  fs.mkdirSync(root, { recursive: true });
  // A different build (another GPU, a driver update) or an unfinished install: made again from scratch.
  const before = trainerInfo(dir);
  if (fs.existsSync(venv) && (!before || before.kind !== plan.kind || before.index !== plan.index)) {
    fs.rmSync(venv, { recursive: true, force: true });
  }
  fs.rmSync(path.join(root, "crowdcode-trainer.json"), { force: true });
  const env = { ...process.env, UV_CACHE_DIR: path.join(root, "cache"), UV_NO_CONFIG: "1", UV_PYTHON_DOWNLOADS: "never", VIRTUAL_ENV: venv };
  delete env.PIP_INDEX_URL;
  delete env.UV_INDEX_URL;
  delete env.UV_EXTRA_INDEX_URL;
  const exec = runStep ?? ((cmd, args, opts) => step(stdout)(cmd, args, opts));
  if (!fs.existsSync(py)) {
    stdout.write(`creating ${venv} …\n`);
    await exec(uv, ["venv", "--python", python, venv], { env });
  }
  stdout.write(`installing PyTorch ${plan.torch} (${plan.kind}) …\n`);
  await exec(uv, ["pip", "install", "--python", py, ...(plan.index ? ["--index-url", plan.index] : []), `torch==${plan.torch}`], { env });
  stdout.write("installing transformers, safetensors, accelerate" + (plan.kind === "cuda" ? ", bitsandbytes" : "") + (plan.kind === "mps" ? ", MLX" : "") + " …\n");
  await exec(uv, ["pip", "install", "--python", py, ...plan.packages], { env });
  // Wheels of an earlier build (another GPU, the CPU) out of the cache; what the environment uses stays.
  await exec(uv, ["cache", "prune"], { env }).catch(() => {});
  const r = await run(py, ["-c", TRAINER_CHECK], { timeout: 300_000 });
  let check = null;
  try {
    check = JSON.parse(r.stdout.trim().split("\n").pop());
  } catch {
    throw new Error(`the training environment installed, but PyTorch does not load: ${r.stderr.trim().split("\n").slice(-3).join(" ")}`);
  }
  fs.writeFileSync(path.join(root, "crowdcode-trainer.json"), JSON.stringify({ kind: plan.kind, torch: check.torch, index: plan.index, pins: TRAINER_PINS, check, installed: new Date().toISOString() }, null, 2));
  if (plan.kind === "mps" && !(check.mlx && check.metal)) {
    stdout.write("note: MLX does not see Metal in the training environment: training uses the processor (slow) until it does\n");
  }
  if (plan.kind === "cuda" && !check.gpu) {
    stdout.write("note: PyTorch does not see the NVIDIA GPU right now (another program may hold it, or the driver needs a restart); training uses it when it does\n");
  }
  return { python: py, kind: plan.kind, check };
}

export const OLLAMA_INSTALL = process.platform === "android" ? "pkg install ollama" : process.platform === "darwin" ? "download it from https://ollama.com/download" : "install it from https://ollama.com/download (its Linux installer asks for your password: it installs system-wide)";
