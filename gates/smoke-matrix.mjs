#!/usr/bin/env node
// DESIGN.md 9.3, the model smoke matrix: real tasks per model family and
// runtime, run the way a person runs them. For each entry the model is fetched
// (downloaded, or pulled by Ollama), configured with `ccode models use`'s
// configureServer, started and stopped by CrowdCode™ itself, and given
// benchmark tasks (ccode bench: headless, decided and contained by Enclawed,
// judged by hidden checks). Reported, not gated: it measures models and
// runtimes, not the engine. Real GPUs and downloads; run by hand.
//
//   node gates/smoke-matrix.mjs [--only NAME,...] [--tasks a,b] [--out DIR]
//
// Ollama runs as its own instance (port 11444, models under ~/models/ollama),
// so an Ollama someone else runs on this computer is never touched.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catalogEntry } from "../src/catalog.mjs";
import { benchHistory, benchCommand } from "../src/bench.mjs";
import { detectHardware } from "../src/hardware.mjs";
import { detectEngines, fetchFor, forRole, localModel, modelsDirOf, useModel } from "../src/models-command.mjs";
import { scoreModel } from "../src/catalog.mjs";

const MATRIX = [
  { name: "vllm-qwen2.5-coder-32b", family: "Qwen2.5-Coder", engine: "vllm", id: "Qwen/Qwen2.5-Coder-32B-Instruct", dir: path.join(os.homedir(), "crowdcode-vllm", "models", "Qwen2.5-Coder-32B-Instruct") },
  { name: "vllm-gpt-oss-20b", family: "gpt-oss", engine: "vllm", id: "openai/gpt-oss-20b" },
  { name: "llamacpp-llama3.1-8b", family: "Llama 3", engine: "llama.cpp", id: "meta-llama/Llama-3.1-8B-Instruct", how: "Q4_K_M" },
  { name: "llamacpp-phi4-mini", family: "Phi-4", engine: "llama.cpp", id: "microsoft/Phi-4-mini-instruct", how: "Q4_K_M" },
  { name: "ollama-qwen3-8b", family: "Qwen3", engine: "ollama", id: "Qwen/Qwen3-8B" },
  { name: "ollama-deepseek-coder-v2", family: "DeepSeek-Coder-V2", engine: "ollama", id: "deepseek-ai/DeepSeek-Coder-V2-Lite-Instruct" },
  { name: "ollama-gemma3-12b", family: "Gemma 3", engine: "ollama", id: "google/gemma-3-27b-it", ollama: "gemma3:12b" },
  { name: "airllm-qwen2.5-coder-1.5b", family: "Qwen2.5-Coder (AirLLM)", engine: "airllm", id: "Qwen/Qwen2.5-Coder-1.5B-Instruct", tasks: "py-palindrome" },
];
const TASKS = "js-median,py-palindrome,js-rename-across-files";
const OLLAMA_PORT = 11444;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

const only = arg("--only")?.split(",") ?? null;
const outDir = path.resolve(arg("--out") ?? path.join(path.dirname(new URL(import.meta.url).pathname), "out"));
fs.mkdirSync(outDir, { recursive: true });
const hw = await detectHardware();
const rows = [];

for (const e of MATRIX.filter((x) => !only || only.includes(x.name))) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `smoke-${e.name}-`));
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: path.join(root, "cfg"), CROWDCODE_STATE_DIR: path.join(root, "state") };
  const t0 = Date.now();
  const row = { ...e, tasks: e.tasks ?? arg("--tasks") ?? TASKS, passed: null, runs: null, seconds: null, tools: null, error: null, detail: [] };
  process.stdout.write(`\n=== ${e.name} (${e.engine}, ${e.id})\n`);
  try {
    const m = { ...catalogEntry(e.id), ...(e.ollama ? { ollama: e.ollama } : {}) };
    const engines = await detectEngines(env);
    if (!engines[e.engine]) {
      throw new Error(`${e.engine} is not installed`);
    }
    let model;
    if (e.dir) {
      model = e.dir;
    } else {
      const s = scoreModel(m, forRole(hw, env, m.role), { engines, only: e.engine });
      model = (await fetchFor(m, e.engine, e.how ?? s.how, { env, stdout: process.stdout })).model;
    }
    const local = e.engine === "ollama" ? null : localModel(model);
    const score = scoreModel(local?.params ? { ...m, ...local } : m, forRole(hw, env, m.role), { engines, only: e.engine });
    useModel(model, { env, role: "coder", score, entry: m, engine: e.engine, hw, bin: typeof engines[e.engine] === "string" ? engines[e.engine] : null });
    if (e.engine === "ollama") {
      // CrowdCode™'s own Ollama, beside anyone else's.
      const f = path.join(env.CROWDCODE_CONFIG_DIR, "config.json");
      const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
      cfg.servers[0].port = OLLAMA_PORT;
      cfg.servers[0].env = { ...(cfg.servers[0].env ?? {}), OLLAMA_MODELS: path.join(modelsDirOf(env), "ollama") };
      fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
    }
    if (e.engine === "vllm" && e.dir) {
      const f = path.join(env.CROWDCODE_CONFIG_DIR, "config.json");
      const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
      cfg.servers[0].env = { ...(cfg.servers[0].env ?? {}), QUANTIZE: "fp8" };
      fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
    }
    let out = "";
    const capture = { write: (s) => ((out += s), process.stdout.write(s)), isTTY: false };
    const code = await benchCommand([], { tasks: row.tasks }, { env, stdout: capture, stderr: capture });
    const last = benchHistory(env.CROWDCODE_STATE_DIR).at(-1);
    if (code !== 0 || !last) {
      throw new Error(out.trim().split("\n").at(-1) ?? `bench exited ${code}`);
    }
    row.passed = last.passed;
    row.runs = last.results.length;
    row.tools = last.results.some((r) => (r.transcript ?? []).some((t) => t.calls)) || last.passed > 0 ? "used" : "none";
    row.detail = last.results.map((r) => `${r.id}: ${r.status}${r.error ? ` (${r.error})` : ""}, ${r.calls} call(s), ${r.seconds} s`);
  } catch (err) {
    row.error = String(err.message ?? err).split("\n")[0];
    process.stdout.write(`  failed: ${row.error}\n`);
  } finally {
    row.seconds = Math.round((Date.now() - t0) / 1000);
    rows.push(row);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const md = [
  `# Model smoke matrix (DESIGN.md 9.3), ${new Date().toISOString().slice(0, 10)}`,
  "",
  `Computer: ${hw.gpus.map((g) => g.name).join(", ") || "no GPU"}, ${Math.round(hw.ramGb)} GB memory. Each entry: fetched, configured, started and stopped by CrowdCode™, tasks run headless through Enclawed and judged by hidden checks.`,
  "",
  "| entry | family | runtime | tasks passed | time | result |",
  "| --- | --- | --- | --- | --- | --- |",
  ...rows.map((r) => `| ${r.name} | ${r.family} | ${r.engine} | ${r.passed == null ? "–" : `${r.passed}/${r.runs}`} | ${r.seconds} s | ${r.error ? `failed: ${r.error.replace(/\|/g, "\\|")}` : r.detail.join("; ").replace(/\|/g, "\\|")} |`),
  "",
].join("\n");
fs.writeFileSync(path.join(outDir, "smoke.md"), md);
fs.writeFileSync(path.join(outDir, "smoke.json"), JSON.stringify(rows, null, 2));
process.stdout.write(`\n${md}\nreport: ${path.join(outDir, "smoke.md")}\n`);
