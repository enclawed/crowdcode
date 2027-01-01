// The setup for the desktop app's page (`ccode setup --events`, setup-events.mjs and
// setup-core.mjs): JSON events out, answers in; every step checked; a failed download
// resumes on Retry; Enclawed's allowance asked in the page. Downloads, installs and the
// model server are stand-ins (no network, no GPU).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { catalogEntry, scoreModel } from "../src/catalog.mjs";
import { checkFix, fixCommand, namesCommand, namesSlash, pageMessage } from "../src/fixes.mjs";
import { mediaMissing, scoreWords, verifyFiles, writeServersConfig } from "../src/setup-core.mjs";
import { runSetupEvents } from "../src/setup-events.mjs";
import { loadServers } from "../src/servers.mjs";
import { tmpRoot } from "./helpers.mjs";

const HW = { gpus: [{ name: "RTX 4090", totalGb: 24, usedGb: 0, bandwidth: 1008, fp8: true }], ramGb: 64, accelerator: "nvidia", cpu: "x", unified: false };
const ID = "Qwen/Qwen2.5-Coder-7B-Instruct";
const REPO = "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF";
const FILE = "qwen2.5-coder-7b-instruct-q8_0.gguf";
const sha = (b) => createHash("sha256").update(b).digest("hex");

/** A stand-in Hugging Face and model server: fetch(url, init). `failFirst`: the first download breaks halfway. */
function fakeHub({ body, failFirst = false }) {
  const requests = [];
  let downloads = 0;
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const impl = async (url, init = {}) => {
    const u = new URL(url);
    requests.push({ url: u.href, range: init.headers?.range ?? null });
    if (u.pathname === "/api/models") {
      return json([{ id: REPO, downloads: 1, tags: ["gguf"] }]);
    }
    if (u.pathname === `/api/models/${REPO}/tree/main`) {
      return json([
        { type: "file", path: FILE, size: body.length, lfs: { oid: sha(body), size: body.length } },
        { type: "file", path: "qwen2.5-coder-7b-instruct-q4_k_m.gguf", size: 10, lfs: { oid: "0".repeat(64), size: 10 } },
      ]);
    }
    if (u.pathname === `/${REPO}/resolve/main/${FILE}`) {
      downloads++;
      const range = /bytes=(\d+)-/.exec(init.headers?.range ?? "");
      const from = range ? Number(range[1]) : 0;
      if (failFirst && downloads === 1) {
        const half = body.subarray(0, body.length >> 1);
        let sent = false;
        const stream = new ReadableStream({
          pull(c) {
            if (!sent) {
              sent = true;
              c.enqueue(half);
            } else {
              c.error(new Error("the disk said no"));
            }
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response(body.subarray(from), { status: from ? 206 : 200 });
    }
    if (u.pathname === "/v1/chat/completions") {
      return json({ choices: [{ message: { content: "Yes, ready to help." } }] });
    }
    return json({ error: "not found" }, 404);
  };
  return { impl, requests, downloads: () => downloads };
}

const END = Symbol("the page goes away");

/** Run the setup with `answer(question) -> value`; resolves { code, events }. */
async function drive({ env, deps, answer, fix = null }) {
  const trace = process.env.SETUP_TRACE;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const events = [];
  let buf = "";
  stdout.on("data", (c) => {
    buf += c;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const l of lines) {
      const ev = JSON.parse(l);
      events.push(ev);
      if (trace && ev.type !== "progress") console.error("EV", JSON.stringify(ev).slice(0, 300));
      if (ev.type === "question") {
        Promise.resolve(answer(ev, events)).then((value) => (value === END ? stdin.end() : stdin.write(`${JSON.stringify({ id: ev.id, value })}\n`)));
      }
    }
  });
  const code = await runSetupEvents({ env, stdin, stdout, deps, fix });
  return { code, events };
}

function setupEnv() {
  const root = tmpRoot();
  const configDir = path.join(root, "cfg");
  fs.mkdirSync(configDir, { recursive: true });
  // A policy that lists hosts: the download hosts must be allowed, in the page.
  fs.writeFileSync(path.join(configDir, "policy.json"), JSON.stringify({ enclawed: { policy: { allowedHosts: ["127.0.0.1"] } } }));
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ modelsDir: path.join(root, "models") }));
  const env = { ...process.env, HOME: root, CROWDCODE_CONFIG_DIR: configDir, CROWDCODE_STATE_DIR: path.join(root, "state"), CROWDCODE_NO_OLLAMA_PROBE: "1" };
  const bin = path.join(root, "bin", "llama-server");
  return { root, configDir, env, bin };
}

function deps({ hub, bin, installs }) {
  const m = catalogEntry(ID);
  return {
    platform: "linux",
    detect: async () => HW,
    runtimes: { vllm: null, "llama.cpp": null, ollama: null, airllm: null },
    rankedModels: async ({ hw, engines }) => ({ list: [{ m, s: scoreModel(m, hw, { engines }), have: false }] }),
    resolveChoice: async (id) => ({ m: catalogEntry(id), dir: null }),
    installRuntime: async (engine, { onProgress }) => {
      installs.push(engine);
      onProgress({ done: 50, total: 100, rate: 10 });
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, "#!/bin/sh\necho 'version: 4242 (stand-in)'\n", { mode: 0o755 });
      onProgress({ done: 100, total: 100, rate: 10 });
      return bin;
    },
    fetchImpl: hub.impl,
    diskFree: () => 1000,
    enclaweder: false,
    start: () => ({ ready: async () => [{ name: "coder", started: true }], stop: async () => [] }),
  };
}

const answers = (over = {}, retries = {}) => (q) => {
  if (over[q.kind]) {
    return over[q.kind](q);
  }
  if (q.kind === "yesno") {
    return false;
  }
  if (q.kind === "model") {
    return { id: q.recommended, engine: "llama.cpp" };
  }
  if (q.kind === "consent") {
    return { allow: true, common: false };
  }
  if (q.kind === "failed") {
    // At most two retries: a test never loops.
    retries.n = (retries.n ?? 0) + 1;
    return retries.n > 2 ? "cancel" : "retry";
  }
  return null;
};

test("app setup: the whole setup as events, each step checked, ending with the model's reply", { skip: process.platform === "win32" }, async () => {
  const { configDir, env, bin } = setupEnv();
  const body = Buffer.from("GGUF".padEnd(4096, "x"));
  const hub = fakeHub({ body });
  const installs = [];
  const asked = [];
  const { code, events } = await drive({ env, deps: deps({ hub, bin, installs }), answer: (q) => (asked.push(q), answers()(q)) });
  const done = events.find((e) => e.type === "done");
  assert.equal(code, 0, JSON.stringify(events.filter((e) => e.type !== "progress"), null, 1));
  assert.equal(done.ok, true);
  assert.equal(done.reply, "Yes, ready to help.");
  // The media question comes before the model list; the list has the scored model, recommended.
  const kinds = asked.map((q) => q.kind);
  assert.ok(kinds.indexOf("yesno") < kinds.indexOf("model"), kinds.join());
  const list = asked.find((q) => q.kind === "model");
  assert.equal(list.recommended, ID);
  assert.match(list.models[0].words, /^(Excellent|Good|Usable) here/);
  assert.ok(list.models[0].runtimes.some((r) => r.engine === "llama.cpp"));
  // Enclawed's allowance asked in the page, for the hosts the download and the install reach.
  const consent = asked.find((q) => q.kind === "consent");
  assert.ok(consent.hosts.includes("huggingface.co") && consent.hosts.includes("github.com"), consent.hosts.join());
  const pol = JSON.parse(fs.readFileSync(path.join(configDir, "policy.json"), "utf8"));
  assert.ok(pol.enclawed.policy.allowedHosts.includes("huggingface.co"));
  // Every step ran and passed its check, in order.
  const ok = events.filter((e) => e.type === "step" && e.state === "ok").map((e) => e.id);
  assert.deepEqual(ok, ["policy", "runtime", "download", "verify", "config", "test"]);
  const detail = Object.fromEntries(events.filter((e) => e.type === "step" && e.state === "ok").map((e) => [e.id, e.detail]));
  assert.match(detail.runtime, /llama\.cpp runs: version: 4242/);
  assert.match(detail.verify, /1 file\(s\), 1 checked against Hugging Face's SHA-256/);
  assert.match(detail.config, /saved and read back/);
  assert.match(detail.test, /Ready: the model answered: "Yes, ready to help\."/);
  // Progress with bytes and a total.
  assert.ok(events.some((e) => e.type === "progress" && e.step === "download" && e.total === body.length && e.done === body.length));
  assert.ok(events.some((e) => e.type === "progress" && e.step === "runtime" && e.total === 100));
  assert.deepEqual(installs, ["llama.cpp"]);
  // The configuration names the model and the installed runtime.
  const [s] = loadServers(env);
  assert.equal(s.engine, "llama.cpp");
  assert.equal(s.bin, bin);
  assert.equal(path.basename(s.model), FILE);
  assert.equal(fs.readFileSync(s.model).length, body.length);
});

test("app setup: a download that fails halfway resumes where it stopped on Retry", { skip: process.platform === "win32" }, async () => {
  const { env, bin } = setupEnv();
  const body = Buffer.from("GGUF".padEnd(8192, "y"));
  const hub = fakeHub({ body, failFirst: true });
  const failed = [];
  const { code, events } = await drive({ env, deps: deps({ hub, bin, installs: [] }), answer: answers({ failed: (q) => (failed.push(q), "retry") }) });
  assert.equal(code, 0, JSON.stringify(events.filter((e) => e.type !== "progress"), null, 1));
  assert.equal(failed.length, 1);
  assert.equal(failed[0].step, "download");
  assert.match(failed[0].text, /the disk said no/);
  assert.doesNotMatch(failed[0].text, /\bccode\b|run the download again/);
  const gets = hub.requests.filter((r) => r.url.includes("/resolve/main/"));
  assert.equal(gets.length, 2);
  assert.equal(gets[0].range, null);
  assert.equal(gets[1].range, `bytes=${body.length >> 1}-`, "the second request continues from the half already here");
  assert.ok(events.some((e) => e.type === "step" && e.id === "download" && e.state === "failed"));
  assert.ok(events.some((e) => e.type === "step" && e.id === "verify" && e.state === "ok"));
});

test("app setup: declining Enclawed's allowance fails the step plainly, and another model can be chosen", { skip: process.platform === "win32" }, async () => {
  const { env, bin } = setupEnv();
  const hub = fakeHub({ body: Buffer.from("GGUF") });
  let n = 0;
  const { code, events } = await drive({
    env,
    deps: deps({ hub, bin, installs: [] }),
    answer: answers({ consent: () => ({ allow: false }), failed: () => (n++ ? "cancel" : "other") }),
  });
  assert.equal(code, 1);
  const f = events.find((e) => e.type === "step" && e.id === "policy" && e.state === "failed");
  assert.match(f.reason, /^Not allowed: Enclawed will refuse/);
  assert.equal(events.filter((e) => e.type === "question" && e.kind === "model").length, 2, "offered the list again");
  assert.equal(hub.requests.filter((r) => r.url.includes("/resolve/")).length, 0, "nothing downloaded");
});

test("app setup: no NVIDIA GPU seen, the page is asked for nvidia-smi; a wrong path is said plainly", { skip: process.platform === "win32" }, async () => {
  const { root, env, bin } = setupEnv();
  const smi = path.join(root, "smi", "nvidia-smi");
  fs.mkdirSync(path.dirname(smi), { recursive: true });
  fs.writeFileSync(smi, "#!/bin/sh\necho 'NVIDIA RTX Test'\n", { mode: 0o755 });
  let calls = 0;
  const d = { ...deps({ hub: fakeHub({ body: Buffer.from("x") }), bin, installs: [] }), detect: async () => (calls++ ? HW : { gpus: [], ramGb: 32, accelerator: "cpu", cpu: "x" }) };
  const paths = [path.join(root, "nope"), smi];
  const { code, events } = await drive({ env, deps: d, answer: answers({ smi: () => ({ path: paths.shift() }), yesno: () => END }) });
  assert.equal(code, 130, "the page went away: stopped");
  const notices = events.filter((e) => e.type === "notice").map((e) => e.text);
  assert.match(notices[0], /there is no .*nope\. Try another path/);
  assert.match(notices[1], /Found: NVIDIA RTX Test\. CrowdCode™ uses this nvidia-smi from now on/);
  const comps = events.filter((e) => e.type === "computer");
  assert.equal(comps[0].askSmi, true);
  assert.equal(comps[1].gpus[0].name, "RTX 4090");
  assert.match(fs.readFileSync(path.join(env.CROWDCODE_CONFIG_DIR, "nvidia-smi.path"), "utf8"), /smi\/nvidia-smi/);
});

test("setup core: checksums are checked, a wrong file is removed; config is read back; plain words", async () => {
  const root = tmpRoot();
  const body = Buffer.from("hello weights");
  fs.writeFileSync(path.join(root, "w.gguf"), body);
  await verifyFiles({ dest: root, files: [{ path: "w.gguf", size: body.length, sha256: sha(body) }] });
  await assert.rejects(verifyFiles({ dest: root, files: [{ path: "w.gguf", size: body.length, sha256: "f".repeat(64) }] }), /does not match its checksum.*removed/);
  assert.equal(fs.existsSync(path.join(root, "w.gguf")), false);
  await assert.rejects(verifyFiles({ dest: root, files: [{ path: "w.gguf", size: 3, sha256: null }] }), /missing from the download/);
  const cfg = path.join(root, "cfg");
  const w = writeServersConfig(cfg, [{ name: "coder", model: "/m/x.gguf", engine: "llama.cpp" }], { env: {} });
  assert.equal(w.servers[0].engine, "llama.cpp");
  assert.deepEqual(mediaMissing(["image"]), ["audio", "video"]);
  assert.match(scoreWords({ score: 85, verdict: "excellent", tokS: 120, ctx: 32768 }), /^Excellent here: about 120 words a second, remembers 32k tokens$/);
});

test("fixes: actions are fixed ids with checked arguments; GUI messages name buttons, never commands", () => {
  assert.deepEqual(checkFix({ action: "install-runtime", args: { engine: "llama.cpp" } }), { action: "install-runtime", args: { engine: "llama.cpp" } });
  assert.throws(() => checkFix({ action: "install-runtime", args: { engine: "ollama" } }), /not allowed/);
  assert.throws(() => checkFix({ action: "install-runtime", args: { engine: "llama.cpp; rm -rf ~" } }), /not allowed/);
  assert.throws(() => checkFix({ action: "rm", args: {} }), /no such fix/);
  assert.throws(() => checkFix({ action: "setup", args: { cmd: "x" } }), /takes no argument/);
  assert.throws(() => checkFix({ action: "__proto__" }), /no such fix/);
  assert.equal(fixCommand({ action: "install-runtime", args: { engine: "vllm" } }), "ccode install vllm");
  const m = pageMessage("server coder: AirLLM is not installed (/x is missing): ccode install airllm");
  assert.equal(m.fixes[0].action, "install-runtime");
  assert.equal(namesCommand(m.text), false, m.text);
  const s = pageMessage("Enclawed's policy does not allow the host gpu; run `ccode setup` or add it to allowedHosts there");
  assert.equal(s.fixes[0].action, "setup");
  assert.equal(namesCommand(s.text), false, s.text);
});

test("doctor in the app: every check's words name buttons, never ccode commands", async () => {
  const root = tmpRoot();
  const { checks } = await import("../src/doctor.mjs");
  const env = { ...process.env, CROWDCODE_GUI: "1", HOME: root, CROWDCODE_CONFIG_DIR: path.join(root, "cfg"), CROWDCODE_STATE_DIR: path.join(root, "state"), CROWDCODE_NO_OLLAMA_PROBE: "1" };
  fs.mkdirSync(env.CROWDCODE_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.CROWDCODE_CONFIG_DIR, "config.json"), JSON.stringify({ servers: [{ name: "coder", model: path.join(root, "gone.gguf"), engine: "llama.cpp", bin: path.join(root, "nope") }] }));
  const list = await checks({ env, hw: { gpus: [], ramGb: 16, accelerator: "cpu", cpu: "x" }, engines: { vllm: null, "llama.cpp": null, ollama: null, airllm: null } });
  for (const c of list) {
    assert.equal(namesCommand(c.text), false, c.text);
    assert.equal(namesCommand(c.fix ?? ""), false, c.fix);
  }
  const missing = list.find((c) => /gone\.gguf is not there/.test(c.text));
  assert.equal(missing.action.action, "setup");
  assert.ok(list.some((c) => c.action?.action === "install-runtime" && c.action.args.engine === "llama.cpp"));
  // In a terminal, the same checks print the commands as before.
  const plain = await checks({ env: { ...env, CROWDCODE_GUI: "" }, hw: { gpus: [], ramGb: 16, accelerator: "cpu", cpu: "x" }, engines: { vllm: null, "llama.cpp": null, ollama: null, airllm: null } });
  assert.ok(plain.some((c) => /ccode install llama\.cpp/.test(c.fix ?? "")));
});

test("app session: the messages a session shows name buttons, never ccode commands; page commands run as events", async () => {
  const { guiWords, fixWords } = await import("../src/web-procs.mjs");
  // What a session started from the app can say (servers.mjs, cli.mjs, models-command.mjs).
  const said = [
    "server coder: AirLLM is not installed (/x/python is missing): ccode install airllm",
    "server coder: Enclawed's policy (user) does not allow the host gpu.lan; run `ccode setup` or add it to allowedHosts there, then start CrowdCode™ again",
    "This llama.cpp is the Vulkan build; on an NVIDIA GPU (and a DGX Spark) install the CUDA build: ccode install llama.cpp",
    "Install vLLM again, with a Python of CrowdCode™'s own that has them (no sudo): ccode install vllm",
    "no model here can hear audio: set up a media model that does (ccode setup), or use one that reads audio",
    "search failed: x (allow Hugging Face once with: ccode models search NAME, outside the session)",
    "now on m. It stays the default (ccode models use NAME changes it).",
    "install it later with: ccode install llama.cpp",
    "if no CrowdCode™ is open: ccode servers stop",
    "a model that fits better: ccode models",
  ];
  for (const t of said) {
    const m = pageMessage(t);
    assert.equal(namesCommand(m.text), false, m.text);
    assert.ok(m.fixes.length, t);
  }
  // Nor a session /command to type: the page names its menu item instead.
  for (const t of ["learning from this session: off (/learn on to start)", "nothing to undo yet; /undo puts back the last task", "Enroll one first: /factor enroll passkey", "find one: /model search NAME", "the screen locks by itself; /lock after N or /lock after off", "other sessions reach it by that name (/sessions lists them)"]) {
    const m = pageMessage(t).text;
    assert.equal(namesSlash(m), false, m);
  }
  const env = { CROWDCODE_GUI: "1" };
  assert.deepEqual(guiWords(["setup"], env), ["setup", "--events"]);
  assert.deepEqual(guiWords(["models"], env), ["setup", "--events"]);
  assert.deepEqual(guiWords(["install", "vllm"], env), ["app-fix", "install-runtime", "vllm", "--events"]);
  assert.deepEqual(guiWords(["setup"], {}), ["setup"], "a terminal's page keeps the text setup");
  assert.deepEqual(fixWords({ action: "install-runtime", args: { engine: "llama.cpp" } }), ["app-fix", "install-runtime", "llama.cpp", "--events"]);
  assert.throws(() => fixWords({ action: "install-runtime", args: { engine: "x y" } }), /not allowed/);
});

test("app setup: the Enclaweder step asks its yes/no in the page and says what it found", { skip: process.platform === "win32" }, async () => {
  const { env, bin } = setupEnv();
  const hub = fakeHub({ body: Buffer.from("GGUF".padEnd(1024, "z")) });
  const asked = [];
  const d = { ...deps({ hub, bin, installs: [] }), enclaweder: async ({ yes, say }) => (say(`Enclaweder: ${(await yes("Do you have an Enclaweder? [y/N]", false)) ? "yes" : "no"}`), {}) };
  const { code, events } = await drive({ env, deps: d, answer: (q) => (asked.push(q), q.text?.startsWith("Do you have") ? true : answers()(q)) });
  assert.equal(code, 0);
  assert.ok(asked.some((q) => q.kind === "yesno" && q.text === "Do you have an Enclaweder?"));
  assert.ok(events.some((e) => e.type === "notice" && e.text === "Enclaweder: yes"));
});

// ---------- the menu's dialogs (src/web/dialogs.js): their jobs, as events ----------

test("Models dialog: a model chosen with a click is downloaded, checked and tested; the media model set up before stays", { skip: process.platform === "win32" }, async () => {
  const { configDir, env, bin } = setupEnv();
  const media = { name: "media", role: "media", model: "/m/media.gguf", engine: "llama.cpp", port: 8101 };
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ modelsDir: path.join(path.dirname(configDir), "models"), servers: [{ name: "coder", model: "/m/old.gguf", engine: "llama.cpp", port: 8100 }, media] }));
  const hub = fakeHub({ body: Buffer.from("GGUF".padEnd(2048, "q")) });
  const asked = [];
  const tested = [];
  const d = { ...deps({ hub, bin, installs: [] }), start: ({ servers }) => (tested.push(servers.map((x) => x.name)), { ready: async () => [{ name: "coder", started: true }], stop: async () => [] }) };
  const { code, events } = await drive({ env, deps: d, fix: { action: "use-model", args: { id: ID, engine: "llama.cpp" } }, answer: (q) => (asked.push(q), answers()(q)) });
  assert.equal(code, 0, JSON.stringify(events.filter((e) => e.type !== "progress"), null, 1));
  assert.ok(!asked.some((q) => q.kind === "model"), "the click is the choice: no model list asked");
  assert.deepEqual(events.filter((e) => e.type === "step" && e.state === "ok").map((e) => e.id), ["policy", "runtime", "download", "verify", "config", "test"]);
  const doc = JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"));
  assert.equal(path.basename(doc.servers.find((x) => x.name === "coder").model), FILE);
  assert.deepEqual(doc.servers.find((x) => x.name === "media"), media, "the media model stays as it was");
  assert.ok(tested.every((names) => !names.includes("media")), "only the new model is started for the test");
  assert.match(events.find((e) => e.type === "done").text, /Ready: .* answered/);
});

test("Models dialog: a search runs in the model list, and a choice from it is set up", { skip: process.platform === "win32" }, async () => {
  const { env, bin } = setupEnv();
  const hub = fakeHub({ body: Buffer.from("GGUF".padEnd(1024, "s")) });
  const searched = [];
  const d = { ...deps({ hub, bin, installs: [] }), search: async (q) => (searched.push(q), [{ id: ID, name: "found", words: "Good here", models: [], runtimes: [] }]) };
  const asked = [];
  const { code, events } = await drive({ env, deps: d, fix: { action: "choose-model", args: { search: "qwen coder" } }, answer: (q) => (asked.push(q), answers()(q)) });
  assert.equal(code, 0, JSON.stringify(events.filter((e) => e.type !== "progress"), null, 1));
  assert.deepEqual(searched, ["qwen coder"]);
  assert.equal(asked.find((q) => q.kind === "model").searched, "qwen coder");
});

test("menu jobs: Enclaweder, second factor, dictation, benchmark and fine-tuning run their core functions in the page", async () => {
  const { env } = setupEnv();
  const run = (fix, d, answer = answers()) => drive({ env, deps: d, fix, answer });
  // Enclaweder: enclawederStep's yes/no in the page; its words as notices.
  let r = await run({ action: "enclaweder", args: {} }, { fw: {}, enclaweder: async ({ yes, say }) => (say(`asked: ${await yes("Require the Enclaweder from now on? [y/N]", false)}`), { connected: true, required: true }) }, answers({ yesno: () => true }));
  assert.equal(r.code, 0);
  assert.ok(r.events.some((e) => e.type === "notice" && e.text === "asked: true"));
  assert.match(r.events.find((e) => e.type === "done").text, /set up and required/);
  // Second factor: a passkey enrolled; a PIN asked is masked, a one-time code readable.
  const asked = [];
  r = await run({ action: "factor-add", args: { kind: "passkey", label: "Mac" } }, { enroll: async (kind, o) => (await o.readCode("Security key PIN:"), await o.readCode("One-time code:"), { ok: true, text: `${kind} "${o.label}" enrolled` }) }, (q) => (asked.push(q), "1234"));
  assert.equal(r.code, 0);
  assert.deepEqual(asked.map((q) => [q.kind, q.secret]), [["text", true], ["text", false]]);
  assert.match(r.events.find((e) => e.type === "done").text, /Passkey "Mac" enrolled/);
  // Turning a scope on with nothing enrolled: refused, plainly.
  const fake = (credentials) => ({ factorStatus: async () => ({ credentials }), secondFactor: async () => ({}), record: async () => {} });
  r = await run({ action: "factor-scope", args: { scope: "undo", on: true } }, { factorEngine: fake([]) });
  assert.equal(r.code, 1);
  assert.match(r.events.find((e) => e.type === "done").text, /Add a passkey or a security key first/);
  // With one enrolled: factorCommand saves it.
  r = await run({ action: "factor-scope", args: { scope: "undo", on: true } }, { factorEngine: fake([{ id: "k1", label: "Mac", kind: "passkey" }]) });
  assert.equal(r.code, 0, JSON.stringify(r.events));
  const { loadFactorScopes } = await import("../src/second-factor.mjs");
  assert.deepEqual(loadFactorScopes(env), ["undo"]);
  // Dictation: voiceStep, its result as the end.
  r = await run({ action: "voice", args: {} }, { voice: async ({ offer }) => ({ ok: offer === false, text: "dictation is set up" }) });
  assert.equal(r.code, 0);
  // Benchmark: its lines as the step's log and progress; a failure says why.
  r = await run({ action: "bench", args: {} }, { bench: async (_r, _o, { stdout }) => (stdout.write("  ✓  1/1 fizz   3 s\n\n1/1 passed (100%) in 3 s with m\ncompare with: ccode bench history\n"), 0) });
  assert.equal(r.code, 0);
  assert.ok(r.events.some((e) => e.type === "log" && /1\/1 passed/.test(e.text)));
  assert.ok(!r.events.some((e) => /ccode /.test(JSON.stringify(e))), "no command to type reaches the page");
  // Fine-tuning: trainCommand's question as Yes/No buttons.
  r = await run({ action: "train", args: { dryRun: false } }, { train: async (o, { stdout, ask }) => (stdout.write(`asked: ${await ask("Install it now? [Y/n] ", true)}\nround kept\n`), 0) }, answers({ yesno: (q) => (assert.equal(q.text, "Install it now?"), true) }));
  assert.equal(r.code, 0);
  assert.equal(r.events.find((e) => e.type === "done").text, "round kept");
});
