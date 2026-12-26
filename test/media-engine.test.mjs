import assert from "node:assert/strict";
import test from "node:test";
import { CATALOG, scoreModel } from "../src/catalog.mjs";
import { downloadPlan } from "../src/setup-core.mjs";
import { quantOf } from "../src/hf.mjs";

const cpuOnly = { gpus: [], accelerator: null, ramGb: 32, cpu: "test CPU" };
const omni = CATALOG.find((m) => m.id === "Qwen/Qwen2.5-Omni-3B");

test("a model Ollama cannot run (no library name, Qwen2.5-Omni) goes to llama.cpp on the CPU, even when only Ollama is installed", () => {
  for (const engines of [{ ollama: true }, { ollama: true, "llama.cpp": true }, null]) {
    const r = scoreModel(omni, cpuOnly, { engines });
    assert.equal(r.engine, "llama.cpp", JSON.stringify(engines));
  }
  assert.equal(scoreModel(omni, cpuOnly, { engines: { ollama: true }, only: "ollama" }).engine, undefined);
});

test("a model in Ollama's library still runs on Ollama on the CPU when Ollama is what is installed", () => {
  const coder = CATALOG.find((m) => m.id === "Qwen/Qwen2.5-Coder-7B-Instruct");
  assert.equal(scoreModel(coder, cpuOnly, { engines: { ollama: true } }).engine, "ollama");
});

test("the build name in a plan's precision is what the GGUF search looks for", () => {
  assert.equal(quantOf("Q4_K_M on the CPU"), "Q4_K_M");
  assert.equal(quantOf("Q8_0"), "Q8_0");
  assert.equal(quantOf("MXFP4"), "MXFP4");
  assert.equal(quantOf(null), "Q4_K_M");
  assert.equal(quantOf("4-bit, layer by layer"), "Q4_K_M");
});

test("a CPU plan for llama.cpp and Ollama searches Hugging Face for Q4_K_M, not 'Q4_K_M on the CPU'", async () => {
  const asked = [];
  const tree = [
    { type: "file", path: "Qwen2.5-Omni-3B-Q4_K_M.gguf", size: 2, lfs: { size: 2, oid: "a" } },
    { type: "file", path: "mmproj-Qwen2.5-Omni-3B-Q8_0.gguf", size: 1, lfs: { size: 1, oid: "b" } },
  ];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    const body = /api\/models\?/.test(String(url)) ? [{ id: "ggml-org/Qwen2.5-Omni-3B-GGUF" }] : tree;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const env = { HF_ENDPOINT: "https://huggingface.co" };
  const l = await downloadPlan(omni, "llama.cpp", "Q4_K_M on the CPU", { env, modelsDir: "/m", fetchImpl });
  assert.deepEqual(l.files.map((f) => f.path), ["Qwen2.5-Omni-3B-Q4_K_M.gguf", "mmproj-Qwen2.5-Omni-3B-Q8_0.gguf"]);
  const coder = { ...omni, id: "Qwen/Qwen2.5-Omni-3B", ollama: null };
  const o = await downloadPlan(coder, "ollama", "Q4_K_M on the CPU", { env, fetchImpl });
  assert.equal(o.model, "hf.co/ggml-org/Qwen2.5-Omni-3B-GGUF:Q4_K_M");
});
