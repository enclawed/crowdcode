// What this computer can run: GPUs (NVIDIA through nvidia-smi; Apple silicon's
// unified memory), system memory, and free disk. Used to score every model for
// this hardware (catalog.mjs). Node built-ins only; nothing leaves the machine.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where a path to nvidia-smi given in setup is kept (CrowdCode™'s config folder, as servers.mjs finds it). */
export function nvidiaSmiFile(env = process.env) {
  const base = env.CROWDCODE_CONFIG_DIR ? path.resolve(env.CROWDCODE_CONFIG_DIR) : path.join(env.XDG_CONFIG_HOME || (process.platform === "win32" && env.APPDATA) || path.join(os.homedir(), ".config"), "crowdcode");
  return path.join(base, "nvidia-smi.path");
}

/**
 * The nvidia-smi to run: CROWDCODE_NVIDIA_SMI, else the path given in setup (nvidiaSmiFile), else
 * the one on PATH, else WSL's (/usr/lib/wsl/lib: WSL puts it on PATH only in windows opened from
 * Windows, not over SSH, in services or from the desktop launcher), else the bare name (it then
 * fails as before: no NVIDIA GPU seen).
 */
export function nvidiaSmi({ env = process.env, exists = fs.existsSync, read = (f) => fs.readFileSync(f, "utf8") } = {}) {
  if (env.CROWDCODE_NVIDIA_SMI && exists(env.CROWDCODE_NVIDIA_SMI)) {
    return env.CROWDCODE_NVIDIA_SMI;
  }
  try {
    const saved = read(nvidiaSmiFile(env)).trim();
    if (saved && exists(saved)) {
      return saved;
    }
  } catch {
    // none given
  }
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  for (const d of String(env[pathKey] ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean)) {
    if (exists(`${d}/nvidia-smi`) || exists(`${d}\\nvidia-smi.exe`)) {
      return "nvidia-smi";
    }
  }
  return exists("/usr/lib/wsl/lib/nvidia-smi") ? "/usr/lib/wsl/lib/nvidia-smi" : "nvidia-smi";
}

/** The GPU names an nvidia-smi reports, or null when it does not run or reports none. */
export function probeNvidiaSmi(file) {
  return new Promise((resolve) => {
    execFile(file, ["--query-gpu=name", "--format=csv,noheader"], { timeout: 15_000, windowsHide: true }, (err, out) => {
      const names = String(out ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
      resolve(err || !names.length ? null : names);
    });
  });
}

/** Keep a path to nvidia-smi given in setup (owner-only file). */
export function saveNvidiaSmi(file, env = process.env) {
  const f = nvidiaSmiFile(env);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, `${file}\n`, { mode: 0o600 });
  return f;
}

/** Memory bandwidth (GB/s) of common GPUs: decoding speed is bound by it. */
const BANDWIDTH = [
  [/RTX PRO 6000 Blackwell|RTX 5090/i, 1792],
  [/B200/i, 8000],
  [/H200/i, 4800],
  [/H100.*(SXM|HBM3)/i, 3350],
  [/H100/i, 2000],
  [/GH200/i, 4000],
  [/GB200/i, 8000],
  [/GB10\b/i, 273], // DGX Spark: LPDDR5X shared with the CPU
  [/A100.*80/i, 2039],
  [/A100/i, 1555],
  [/L40S|L40/i, 864],
  [/RTX 6000 Ada/i, 960],
  [/RTX A6000/i, 768],
  [/RTX 5080/i, 960],
  [/RTX 5070 Ti/i, 896],
  [/RTX 5070/i, 672],
  [/RTX 5060/i, 448],
  [/RTX 4090/i, 1008],
  [/RTX 4080/i, 717],
  [/RTX 4070 Ti/i, 672],
  [/RTX 4070/i, 504],
  [/RTX 4060 Ti/i, 288],
  [/RTX 4060/i, 272],
  [/RTX 3090/i, 936],
  [/RTX 3080/i, 760],
  [/RTX 3070/i, 448],
  [/RTX 3060/i, 360],
  [/A10G?\b/i, 600],
  [/T4\b/i, 320],
  [/V100/i, 900],
];
/** FP8 weights in hardware: Ada, Hopper, Blackwell (compute capability 8.9 and up). */
const FP8 = /RTX (40|50)\d\d|RTX PRO|RTX 6000 Ada|L40|L4\b|H100|H200|GH200|GB200|GB10\b|B200|B100|Thor/i;

const APPLE_BANDWIDTH = [
  [/M\d Ultra/i, 800],
  [/M4 Max/i, 546],
  [/M\d Max/i, 400],
  [/M4 Pro/i, 273],
  [/M\d Pro/i, 200],
  [/M4/i, 120],
  [/M\d/i, 100],
];

const run = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });

export function bandwidthOf(name) {
  return BANDWIDTH.find(([re]) => re.test(name))?.[1] ?? null;
}

/**
 * Rows of `nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv,noheader,nounits`:
 * [{ name, totalMb, usedMb }], memory null where the driver reports none ("[N/A]",
 * "[Not Supported]": GPUs that share system memory).
 */
export function parseSmi(text) {
  const out = [];
  for (const line of String(text).trim().split("\n")) {
    const f = line.split(",").map((x) => x.trim());
    if (f.length < 3 || !f[0] || /^(name|no devices)/i.test(f[0])) {
      continue;
    }
    const mb = (x) => (/^\d+(\.\d+)?$/.test(x) ? Number(x) : null);
    // A name never has a comma in practice; join the rest back if one does.
    const name = f.slice(0, f.length - 2).join(", ");
    out.push({ name, totalMb: mb(f[f.length - 2]), usedMb: mb(f[f.length - 1]) });
  }
  return out;
}

/**
 * { gpus: [{ name, totalGb, usedGb, bandwidth, fp8 }], unified: bool, ramGb, freeRamGb,
 *   platform, cpu, accelerator: "nvidia" | "amd" | "apple" | "cpu" }
 */
export async function detectHardware({ runImpl = run, amdImpl = amdGpus, smiPath = runImpl === run ? nvidiaSmi() : "nvidia-smi" } = {}) {
  const hw = { gpus: [], unified: false, ramGb: os.totalmem() / 2 ** 30, freeRamGb: os.freemem() / 2 ** 30, platform: process.platform, cpu: cpuName(), accelerator: "cpu" };
  // A runner given (tests) is asked by the plain name; the real one runs the nvidia-smi found (nvidiaSmi).
  const smi = await runImpl(smiPath, ["--query-gpu=name,memory.total,memory.used", "--format=csv,noheader,nounits"]);
  if (smi) {
    for (const g of parseSmi(smi)) {
      if (g.totalMb == null) {
        // Unified memory (DGX Spark's GB10, Jetson Thor): nvidia-smi reports no memory of
        // its own ("[N/A]"), because the GPU uses system memory, as much as is free.
        // The whole memory is the GPU's to use: its installed size (the GB10's 128 GB; Linux
        // reports a little less, what firmware keeps back), and what the system uses now is
        // not another program on the GPU.
        hw.unified = true;
        hw.gpus.push({ name: g.name, totalGb: unifiedMemoryGb(g.name, hw.ramGb), usedGb: 0, bandwidth: bandwidthOf(g.name) ?? 273, fp8: FP8.test(g.name) });
      } else {
        hw.gpus.push({ name: g.name, totalGb: g.totalMb / 1024, usedGb: (g.usedMb ?? 0) / 1024, bandwidth: bandwidthOf(g.name) ?? 500, fp8: FP8.test(g.name) });
      }
    }
    if (hw.gpus.length) {
      hw.accelerator = "nvidia";
    }
  }
  if (!hw.gpus.length && process.platform === "linux") {
    // AMD (ROCm): the amdgpu driver's own report of each card's memory.
    for (const g of amdImpl()) {
      hw.gpus.push({ name: g.name, totalGb: g.totalMb / 1024, usedGb: (g.usedMb ?? 0) / 1024, bandwidth: 500, fp8: false });
      hw.accelerator = "amd";
    }
  }
  if (!hw.gpus.length && process.platform === "darwin") {
    const brand = (await runImpl("sysctl", ["-n", "machdep.cpu.brand_string"]))?.trim() ?? "";
    if (/Apple/i.test(brand)) {
      // Unified memory: the GPU may use most of it (macOS keeps the rest).
      hw.unified = true;
      hw.accelerator = "apple";
      hw.gpus.push({ name: brand, totalGb: hw.ramGb * 0.75, usedGb: 0, bandwidth: APPLE_BANDWIDTH.find(([re]) => re.test(brand))?.[1] ?? 100, fp8: false });
    }
  }
  return hw;
}

/**
 * AMD GPUs from the amdgpu driver's sysfs files (no ROCm tools needed): [{ name, totalMb, usedMb }].
 * `root`: /sys/class/drm (tests give another).
 */
export function amdGpus({ root = "/sys/class/drm", read = (p) => fs.readFileSync(p, "utf8").trim() } = {}) {
  const out = [];
  let cards = [];
  try {
    cards = fs.readdirSync(root).filter((n) => /^card\d+$/.test(n));
  } catch {
    return out;
  }
  for (const c of cards.sort()) {
    const dev = `${root}/${c}/device`;
    try {
      if (read(`${dev}/vendor`) !== "0x1002") {
        continue;
      }
      const total = Number(read(`${dev}/mem_info_vram_total`));
      if (!(total > 2 ** 30)) {
        continue; // an integrated GPU with a small carve-out: not one to train or run models on
      }
      let name = "AMD GPU";
      try {
        name = read(`${dev}/product_name`) || name;
      } catch {
        // older kernels have no product_name
      }
      let used = 0;
      try {
        used = Number(read(`${dev}/mem_info_vram_used`)) || 0;
      } catch {
        // not reported
      }
      out.push({ name, totalMb: total / 2 ** 20, usedMb: used / 2 ** 20 });
    } catch {
      // not a GPU with memory info
    }
  }
  return out;
}

/**
 * The processor's name. Linux on ARM has no "model name" in /proc/cpuinfo, so Node says
 * "unknown": the device tree's model (DGX Spark, a Raspberry Pi), else lscpu's, is used there.
 */
export function cpuName({ cpus = os.cpus(), read = (p) => fs.readFileSync(p, "utf8"), platform = process.platform } = {}) {
  const model = cpus[0]?.model?.trim();
  if (model && model.toLowerCase() !== "unknown") {
    return model;
  }
  if (platform === "linux") {
    for (const p of ["/proc/device-tree/model"]) {
      try {
        const m = read(p).replace(/\0/g, "").trim();
        if (m) {
          return `${m} (${cpus.length} cores)`;
        }
      } catch {
        // not there
      }
    }
    try {
      const info = read("/proc/cpuinfo");
      const part = /^CPU part\s*:\s*0x([0-9a-f]+)/im.exec(info)?.[1];
      const ARM = { d81: "Cortex-A720", d87: "Cortex-A725", d85: "Cortex-X925", d8e: "Cortex-A725", d4f: "Neoverse V2", d40: "Neoverse V1", d0c: "Neoverse N1", d49: "Neoverse N2" };
      if (part) {
        return `ARM ${ARM[part.toLowerCase()] ?? `CPU part 0x${part}`} (${cpus.length} cores)`;
      }
    } catch {
      // not readable
    }
  }
  return `${cpus.length || "?"} cores`;
}

/** Installed memory of a GPU that shares the system's (GB10: 128 GB), else what Linux reports. */
export function unifiedMemoryGb(name, ramGb) {
  if (/GB10\b/i.test(name)) {
    return Math.max(128, ramGb);
  }
  return ramGb;
}

/** Free disk space (GB) where `dir` is (or would be). */
export function diskFreeGb(dir) {
  let d = dir;
  while (d && !fs.existsSync(d)) {
    const up = d.replace(/[\\/][^\\/]*$/, "");
    if (up === d) {
      break;
    }
    d = up;
  }
  try {
    const s = fs.statfsSync(d || "/");
    return (s.bavail * s.bsize) / 1e9;
  } catch {
    return null;
  }
}

/** One line about the hardware, for listings. */
export function describeHardware(hw) {
  if (!hw.gpus.length) {
    return `no GPU found: ${hw.cpu}, ${hw.ramGb.toFixed(0)} GB RAM (models run on the CPU, slowly)`;
  }
  const g = hw.gpus;
  const same = g.every((x) => x.name === g[0].name);
  const gpus = same ? `${g.length > 1 ? `${g.length}× ` : ""}${g[0].name} (${g[0].totalGb.toFixed(0)} GB${hw.unified ? " unified memory, shared with the processor" : ""})` : g.map((x) => `${x.name} (${x.totalGb.toFixed(0)} GB)`).join(" + ");
  if (hw.unified) {
    return gpus;
  }
  const busy = g.reduce((s, x) => s + x.usedGb, 0);
  return `${gpus}, ${hw.ramGb.toFixed(0)} GB RAM${busy > 1 ? `; ${busy.toFixed(0)} GB of GPU memory in use now` : ""}`;
}
