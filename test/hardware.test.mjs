import assert from "node:assert/strict";
import test from "node:test";
import { describeHardware, detectHardware, parseSmi } from "../src/hardware.mjs";

const smi = (out) => async (cmd) => (/(^|\/)nvidia-smi$/.test(cmd) ? out : null);

test("hardware: a discrete NVIDIA GPU is read from nvidia-smi", async () => {
  const hw = await detectHardware({ runImpl: smi("NVIDIA GeForce RTX 4090, 24564, 1024\n") });
  assert.equal(hw.accelerator, "nvidia");
  assert.equal(hw.unified, false);
  assert.equal(hw.gpus.length, 1);
  assert.equal(hw.gpus[0].totalGb, 24564 / 1024);
  assert.equal(hw.gpus[0].bandwidth, 1008);
  assert.equal(hw.gpus[0].fp8, true);
});

test("hardware: DGX Spark's GB10 (memory [N/A]: unified) is found, with system memory", async () => {
  for (const out of ["NVIDIA GB10, [N/A], [N/A]\n", "NVIDIA GB10, [Not Supported], [Not Supported]\n"]) {
    const hw = await detectHardware({ runImpl: smi(out) });
    assert.equal(hw.accelerator, "nvidia", out);
    assert.equal(hw.unified, true);
    assert.equal(hw.gpus.length, 1);
    const g = hw.gpus[0];
    assert.equal(g.name, "NVIDIA GB10");
    assert.equal(g.totalGb, Math.max(128, hw.ramGb), "the GB10's installed 128 GB");
    assert.equal(g.usedGb, 0, "the system's own use is not another program's GPU share");
    assert.equal(g.bandwidth, 273);
    assert.equal(g.fp8, true);
    assert.match(describeHardware(hw), /^NVIDIA GB10 \(128 GB unified memory, shared with the processor\)$/);
  }
});

test("hardware: nvidia-smi without a GPU, or missing, means none", async () => {
  assert.equal((await detectHardware({ runImpl: smi("No devices were found\n") })).gpus.length, 0);
  assert.equal((await detectHardware({ runImpl: smi(null) })).gpus.length, 0);
  assert.deepEqual(parseSmi("A, 10, 2\nB, [N/A], [N/A]\n"), [
    { name: "A", totalMb: 10, usedMb: 2 },
    { name: "B", totalMb: null, usedMb: null },
  ]);
});

test("hardware: an ARM CPU that Node calls unknown is named from the device tree, else its CPU part", async () => {
  const { cpuName } = await import("../src/hardware.mjs");
  const cpus = Array.from({ length: 20 }, () => ({ model: "unknown" }));
  assert.equal(cpuName({ cpus, platform: "linux", read: (p) => (p.includes("device-tree") ? "NVIDIA DGX Spark\0" : "") }), "NVIDIA DGX Spark (20 cores)");
  const noTree = (p) => {
    if (p.includes("model")) {
      throw new Error("ENOENT");
    }
    return "processor\t: 0\nCPU implementer\t: 0x41\nCPU part\t: 0xd85\n";
  };
  assert.equal(cpuName({ cpus, platform: "linux", read: noTree }), "ARM Cortex-X925 (20 cores)");
  assert.equal(cpuName({ cpus: [{ model: "AMD Ryzen 9" }], platform: "linux" }), "AMD Ryzen 9");
});

test("hf: a GGUF lookup that cannot reach Hugging Face says so (not 'no build found')", async () => {
  const { hfFindGguf } = await import("../src/hf.mjs");
  const down = async () => {
    throw new Error("getaddrinfo ENOTFOUND huggingface.co");
  };
  await assert.rejects(hfFindGguf("Qwen/Qwen3-Coder-30B-A3B-Instruct", "Q4_K_M", { env: {}, fetchImpl: down }), /could not search Hugging Face.*ENOTFOUND/);
});
