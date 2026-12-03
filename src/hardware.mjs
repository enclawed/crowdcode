// What this computer can run: GPUs (NVIDIA through nvidia-smi; Apple silicon's
// unified memory), system memory, and free disk. Used to score every model for
// this hardware (catalog.mjs). Node built-ins only; nothing leaves the machine.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

/** Memory bandwidth (GB/s) of common GPUs: decoding speed is bound by it. */
const BANDWIDTH = [
  [/RTX PRO 6000 Blackwell|RTX 5090/i, 1792],
  [/B200/i, 8000],
  [/H200/i, 4800],
  [/H100.*(SXM|HBM3)/i, 3350],
  [/H100/i, 2000],
  [/GH200/i, 4000],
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
const FP8 = /RTX (40|50)\d\d|RTX PRO|RTX 6000 Ada|L40|L4\b|H100|H200|GH200|B200|B100/i;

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
 * { gpus: [{ name, totalGb, usedGb, bandwidth, fp8 }], unified: bool, ramGb, freeRamGb,
 *   platform, cpu, accelerator: "nvidia" | "apple" | "cpu" }
 */
export async function detectHardware({ runImpl = run } = {}) {
  const hw = { gpus: [], unified: false, ramGb: os.totalmem() / 2 ** 30, freeRamGb: os.freemem() / 2 ** 30, platform: process.platform, cpu: os.cpus()[0]?.model ?? "?", accelerator: "cpu" };
  const smi = await runImpl("nvidia-smi", ["--query-gpu=name,memory.total,memory.used", "--format=csv,noheader,nounits"]);
  if (smi) {
    for (const line of smi.trim().split("\n")) {
      const m = /^(.+?),\s*(\d+),\s*(\d+)/.exec(line.trim());
      if (m) {
        hw.gpus.push({ name: m[1], totalGb: Number(m[2]) / 1024, usedGb: Number(m[3]) / 1024, bandwidth: bandwidthOf(m[1]) ?? 500, fp8: FP8.test(m[1]) });
      }
    }
    if (hw.gpus.length) {
      hw.accelerator = "nvidia";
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
  const gpus = same ? `${g.length > 1 ? `${g.length}× ` : ""}${g[0].name} (${g[0].totalGb.toFixed(0)} GB${hw.unified ? " unified" : ""})` : g.map((x) => `${x.name} (${x.totalGb.toFixed(0)} GB)`).join(" + ");
  const busy = g.reduce((s, x) => s + x.usedGb, 0);
  return `${gpus}, ${hw.ramGb.toFixed(0)} GB RAM${busy > 1 ? `; ${busy.toFixed(0)} GB of GPU memory in use now` : ""}`;
}
