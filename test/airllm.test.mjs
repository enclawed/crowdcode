// AirLLM, the fourth runtime: it is chosen only for models nothing else can hold
// here (and said to be slow), configured and started like the others, and its
// server (scripts/airllm-serve.py) speaks the OpenAI protocol CrowdCode™ uses:
// plain and streamed replies with token counts, a context limit CrowdCode™
// recognizes, and `tools` refused so CrowdCode™ switches to text tool calls.
// The server runs for real here, over a stand-in `airllm` (and torch and
// transformers) that writes a fixed reply.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { catalogEntry, scoreModel } from "../src/catalog.mjs";
import { chat, detectServer, ToolsUnsupported } from "../src/model-client.mjs";
import { speedText, useModel } from "../src/models-command.mjs";
import { AIRLLM_PYTHON, launchOf, loadServers } from "../src/servers.mjs";
import { tmpRoot } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALL = { vllm: "/x/vllm", "llama.cpp": "/x/llama-server", ollama: "/x/ollama", airllm: "/x/python" };
const laptop = { gpus: [{ name: "RTX 4060 Laptop", totalGb: 8, usedGb: 0, bandwidth: 256, fp8: true }], ramGb: 32, accelerator: "nvidia" };

test("airllm: only for models nothing else holds here, scored as slow, and said so", () => {
  const big = catalogEntry("meta-llama/Llama-3.3-70B-Instruct");
  const s = scoreModel(big, laptop, { engines: ALL });
  assert.equal(s.engine, "airllm", "a 70B model on an 8 GB GPU and 32 GB of memory: only AirLLM runs it");
  assert.ok(s.score > 0 && s.score < 40, `poor at best: ${s.score}`);
  assert.ok(s.tokS < 1);
  assert.match(s.notes.join(" "), /s per token here, so for unattended work/);
  assert.match(speedText(s.tokS), /^~\d+ s\/tok$/);
  assert.equal(speedText(25.4), "~25 tok/s");
  // A model that fits the GPU, or the memory for the CPU, never goes to AirLLM.
  const q7 = catalogEntry("Qwen/Qwen2.5-Coder-7B-Instruct");
  assert.notEqual(scoreModel(q7, laptop, { engines: ALL }).engine, "airllm");
  assert.notEqual(scoreModel(q7, { gpus: [], ramGb: 32, accelerator: "cpu" }, { engines: ALL }).engine, "airllm");
  // Asked for, it is scored on its own; not on a Mac, nor for GGUF or 4-bit builds.
  assert.equal(scoreModel(q7, laptop, { engines: ALL, only: "airllm" }).engine, "airllm");
  assert.equal(scoreModel(big, { ...laptop, accelerator: "apple" }, { engines: ALL, only: "airllm" }).score, 0);
  assert.equal(scoreModel({ ...big, source: "gguf" }, laptop, { engines: ALL, only: "airllm" }).score, 0);
  // Not installed: still offered, a little lower, with how to install it.
  const missing = scoreModel(big, laptop, { engines: { ...ALL, airllm: null } });
  assert.equal(missing.engine, "airllm");
  assert.ok(missing.score < s.score);
  assert.match(missing.notes.join(" "), /AirLLM is not installed/);
});

test("airllm: configured and launched like the other runtimes", () => {
  const root = tmpRoot();
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: path.join(root, "cfg") };
  const big = catalogEntry("meta-llama/Llama-3.3-70B-Instruct");
  const dir = path.join(root, "models", "Llama-3.3-70B-Instruct");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), "{}");
  useModel(dir, { env, score: scoreModel(big, laptop, { engines: ALL }), entry: big, engine: "airllm", hw: laptop });
  const c = loadServers(env)[0];
  assert.equal(c.engine, "airllm");
  assert.equal(c.port, 8090);
  assert.equal(c.bin, AIRLLM_PYTHON(), "the Python ccode install airllm sets up");
  assert.ok(c.startTimeoutSec >= 3600, "the first start splits the model: it may take hours");
  const l = launchOf(c);
  assert.equal(l.cmd, c.bin);
  assert.equal(path.basename(l.args[0]), "airllm-serve.py");
  assert.equal(l.args[1], dir);
  const arg = (k) => l.args[l.args.indexOf(k) + 1];
  assert.equal(arg("--port"), "8090");
  assert.equal(arg("--name"), "Llama-3.3-70B-Instruct");
  assert.equal(arg("--ctx"), String(c.ctx));
  assert.equal(arg("--compression"), "4bit");
  assert.equal(arg("--shards"), path.join(root, "models", ".airllm", "Llama-3.3-70B-Instruct"), "the per-layer split next to the model");
});

/** Stand-ins for airllm, torch and transformers: a model that replies "Hello from AirLLM", word by word. */
function stubs(dir, log) {
  const w = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  w("torch/__init__.py", "import contextlib\n@contextlib.contextmanager\ndef inference_mode():\n    yield\n");
  w(
    "transformers/__init__.py",
    `import queue
class StoppingCriteria: pass
class StoppingCriteriaList(list): pass
class TextIteratorStreamer:
    def __init__(self, tok, skip_prompt=False, skip_special_tokens=False):
        self.q = queue.Queue()
    def put(self, text): self.q.put(text)
    def end(self): self.q.put(None)
    def __iter__(self):
        while True:
            x = self.q.get()
            if x is None:
                return
            yield x
`,
  );
  w(
    "airllm/__init__.py",
    `import json, os
class T:
    def __init__(self, n): self.shape = (1, n)
    def to(self, device): return self
class Tok:
    def apply_chat_template(self, messages, add_generation_prompt=False, return_tensors=None, return_dict=False):
        n = sum(len(m["content"].split()) + 2 for m in messages)
        return {"input_ids": T(n)}
class Model:
    device = "cpu"
    def __init__(self): self.tokenizer = Tok()
    def generate(self, input_ids=None, max_new_tokens=0, streamer=None, stopping_criteria=(), **kw):
        words = ["Hello", " from", " AirLLM"][:max_new_tokens]
        n = 0
        for w in words:
            if any(c(None, None) for c in stopping_criteria):
                break
            streamer.put(w)
            n += 1
        streamer.end()
        return T(input_ids.shape[1] + n)
class AutoModel:
    @staticmethod
    def from_pretrained(path, compression=None, layer_shards_saving_path=None, max_seq_len=512, hf_token=None):
        with open(os.environ["STUB_LOG"], "w") as f:
            json.dump({"path": path, "compression": compression, "shards": layer_shards_saving_path, "max_seq_len": max_seq_len}, f)
        return Model()
`,
  );
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test("airllm: its server speaks the OpenAI protocol CrowdCode™ uses", { skip: !fs.existsSync("/usr/bin/python3") && "no python3" }, async () => {
  const root = tmpRoot();
  const lib = path.join(root, "lib");
  const log = path.join(root, "loaded.json");
  stubs(lib, log);
  const model = path.join(root, "Big-Model");
  fs.mkdirSync(model);
  const port = await freePort();
  const shards = path.join(root, ".airllm", "Big-Model");
  const p = spawn("python3", [path.join(ROOT, "scripts", "airllm-serve.py"), model, "--port", String(port), "--ctx", "64", "--shards", shards], { env: { ...process.env, PYTHONPATH: lib, STUB_LOG: log }, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (b) => (err += b));
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  try {
    let server = null;
    for (let i = 0; i < 100 && !server; i++) {
      server = await detectServer({ baseUrl }).catch(() => null);
      if (!server) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(server, `the server answers: ${err}`);
    assert.equal(server.kind, "airllm");
    assert.equal(server.model, "Big-Model");
    assert.equal(server.maxModelLen, 64);
    assert.deepEqual(JSON.parse(fs.readFileSync(log, "utf8")), { path: model, compression: "4bit", shards, max_seq_len: 64 });
    assert.ok(fs.existsSync(shards), "the split's folder is made");

    const messages = [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }];
    const plain = await chat({ baseUrl, model: server.model, messages });
    assert.equal(plain.content, "Hello from AirLLM");
    assert.equal(plain.finishReason, "stop");
    assert.equal(plain.usage.completion, 3);
    assert.ok(plain.usage.prompt > 0);

    const pieces = [];
    const streamed = await chat({ baseUrl, model: server.model, messages: [...messages, { role: "tool", tool_call_id: "c1", content: "result" }], onToken: (t) => pieces.push(t), streamUsage: true });
    assert.equal(streamed.content, "Hello from AirLLM");
    assert.ok(pieces.length >= 3, "streamed piece by piece");
    assert.deepEqual(streamed.usage, { prompt: streamed.usage.prompt, completion: 3 });

    await assert.rejects(chat({ baseUrl, model: server.model, messages, tools: [{ type: "function", function: { name: "x", parameters: {} } }] }), ToolsUnsupported, "CrowdCode™ then uses text tool calls");
    await assert.rejects(chat({ baseUrl, model: server.model, messages: [{ role: "user", content: "word ".repeat(80) }] }), /maximum context length/, "what CrowdCode™ fits the conversation on");
  } finally {
    p.kill();
  }
});
