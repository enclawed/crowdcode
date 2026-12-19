import assert from "node:assert/strict";
import test from "node:test";
import { nvidiaSmi } from "../src/hardware.mjs";

test("WSL: nvidia-smi is found in /usr/lib/wsl/lib when it is not on PATH (SSH, services, the desktop launcher)", () => {
  const only = (p) => (f) => f === p;
  assert.equal(nvidiaSmi({ env: { PATH: "/usr/bin:/bin" }, exists: only("/usr/lib/wsl/lib/nvidia-smi") }), "/usr/lib/wsl/lib/nvidia-smi");
  assert.equal(nvidiaSmi({ env: { PATH: "/usr/bin:/bin" }, exists: only("/usr/bin/nvidia-smi") }), "nvidia-smi", "on PATH: the PATH one");
  assert.equal(nvidiaSmi({ env: { PATH: "/usr/bin" }, exists: () => false }), "nvidia-smi", "none: as before (fails, no GPU)");
});

test("a path to nvidia-smi given in setup is kept and used first; one that reports no GPU is not", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { tmpRoot } = await import("./helpers.mjs");
  const { nvidiaSmiFile, probeNvidiaSmi, saveNvidiaSmi } = await import("../src/hardware.mjs");
  const root = tmpRoot();
  const env = { CROWDCODE_CONFIG_DIR: path.join(root, "cfg"), PATH: "/usr/bin" };
  const good = path.join(root, "nvidia-smi");
  fs.writeFileSync(good, "#!/bin/sh\necho 'NVIDIA RTX Test 24GB'\n", { mode: 0o755 });
  const dud = path.join(root, "not-smi");
  fs.writeFileSync(dud, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  assert.deepEqual(await probeNvidiaSmi(good), ["NVIDIA RTX Test 24GB"]);
  assert.equal(await probeNvidiaSmi(dud), null);
  assert.equal(await probeNvidiaSmi(path.join(root, "missing")), null);
  const f = saveNvidiaSmi(good, env);
  assert.equal(f, nvidiaSmiFile(env));
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(nvidiaSmi({ env }), good, "the saved path wins over PATH and WSL's folder");
  assert.equal(nvidiaSmi({ env: { ...env, CROWDCODE_NVIDIA_SMI: dud } }), dud, "the environment variable wins over the saved path");
  fs.rmSync(good);
  assert.notEqual(nvidiaSmi({ env }), good, "a saved path that is gone is not used");
});

test("llama.cpp on a system without libgomp (WSL, containers): the library is put next to llama-server, no sudo; a library that cannot be had is said plainly", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { tmpRoot } = await import("./helpers.mjs");
  const { ensureLibs, missingLibs } = await import("../src/install-runtime.mjs");
  const root = tmpRoot();
  const bin = path.join(root, "llama-server");
  fs.writeFileSync(bin, "");
  const run = (f) => (fs.existsSync(path.join(path.dirname(f), "libgomp.so.1")) ? "" : "\tlibgomp.so.1 => not found\n\tlibc.so.6 => /lib/libc.so.6\n");
  assert.deepEqual(missingLibs(bin, { run }), ["libgomp.so.1"]);
  assert.deepEqual(missingLibs(bin, { run, platform: "darwin" }), [], "only Linux");
  const lib = path.join(root, "from-package", "libgomp.so.1");
  fs.mkdirSync(path.dirname(lib));
  fs.writeFileSync(lib, "ELF");
  let asked = null;
  assert.deepEqual(await ensureLibs(bin, { platform: "linux", run, fetchLib: (pkg) => ((asked = pkg), [lib]) }), ["libgomp.so.1"]);
  assert.equal(asked, "libgomp1");
  assert.ok(fs.existsSync(path.join(root, "libgomp.so.1")));
  fs.rmSync(path.join(root, "libgomp.so.1"));
  await assert.rejects(ensureLibs(bin, { platform: "linux", run, fetchLib: () => [] }), /lacks libgomp\.so\.1 \(the libgomp1 package\)/);
  // Not to be had without administrator rights: the person is asked, and the package manager installs it on yes.
  const plan = () => ({ pm: "dnf", packages: ["libgomp"], cmd: "sudo", args: ["dnf", "install", "-y", "libgomp"], elevate: "sudo" });
  let question = null;
  let ran = null;
  const got = await ensureLibs(bin, { platform: "linux", run, fetchLib: () => [], plan, ask: async (q) => ((question = q), true), runInstall: async (p) => ((ran = p), fs.writeFileSync(path.join(root, "libgomp.so.1"), "ELF"), 0) });
  assert.deepEqual(got, ["libgomp.so.1"]);
  assert.match(question, /llama\.cpp needs libgomp\.so\.1, which this system lacks\. Install libgomp now with dnf \(sudo asks for your password\)\?/);
  assert.deepEqual(ran.args, ["dnf", "install", "-y", "libgomp"]);
  fs.rmSync(path.join(root, "libgomp.so.1"));
  await assert.rejects(ensureLibs(bin, { platform: "linux", run, fetchLib: () => [], plan, ask: async () => false, runInstall: async () => assert.fail("never without a yes") }), /lacks libgomp/);
  // Each package manager's name for it, and its administrator prompt.
  const { systemInstallPlan } = await import("../src/install-runtime.mjs");
  const has = (...names) => (n) => (names.includes(n) ? `/usr/bin/${n}` : null);
  assert.deepEqual(systemInstallPlan(["libgomp.so.1"], { which: has("pacman", "sudo"), tty: true }).args, ["pacman", "-S", "--noconfirm", "--needed", "gcc-libs"]);
  assert.equal(systemInstallPlan(["libgomp.so.1"], { which: has("apt-get", "sudo", "pkexec"), tty: false, desktop: true }).cmd, "pkexec", "from the app (no terminal): a password window");
  assert.equal(systemInstallPlan(["libgomp.so.1"], { which: has("sudo") }), null, "no known package manager");
});

test("llama.cpp that cannot see the NVIDIA GPU: asked with --list-devices, and its CUDA libraries put back next to it", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { tmpRoot } = await import("./helpers.mjs");
  const { llamaSeesCuda, repairCudaLibs } = await import("../src/install-runtime.mjs");
  const list = (out) => (file, args, opts, cb) => cb(null, out, "");
  assert.equal(await llamaSeesCuda("/x/llama-server", { exec: list("Available devices:\n  (none)\n") }), false);
  assert.equal(await llamaSeesCuda("/x/llama-server", { exec: list("Available devices:\n  CUDA0: NVIDIA GeForce RTX 3080 Laptop GPU (8192 MiB, 7900 MiB free)\n") }), true);
  // An install from before 1.0.8: the CUDA runtime left in its archive's own folder.
  const root = path.join(tmpRoot(), "b1");
  const here = path.join(root, "llama-b1-bin-ubuntu-cuda-12.8-x64");
  const rt = path.join(root, "cudart-llama-b1-bin-ubuntu-cuda-12.8-x64");
  fs.mkdirSync(here, { recursive: true });
  fs.mkdirSync(rt, { recursive: true });
  fs.writeFileSync(path.join(here, "llama-server"), "");
  for (const f of ["libcudart.so.12", "libcublas.so.12", "libcublasLt.so.12"]) {
    fs.writeFileSync(path.join(rt, f), "ELF");
  }
  assert.equal(repairCudaLibs(path.join(here, "llama-server")), true);
  assert.ok(fs.existsSync(path.join(here, "libcudart.so.12")) && fs.existsSync(path.join(here, "libcublasLt.so.12")));
  assert.equal(repairCudaLibs(path.join(here, "llama-server")), false, "nothing left to repair");
});
