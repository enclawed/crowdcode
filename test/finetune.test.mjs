// Fine-tuning (finetune.mjs, scripts/crowdcode-train.py): lessons and
// corrections from approved sessions, replay, the time limit and estimates,
// the regression gate's decision, patches (same base: plugged in; another
// base: lessons kept), and, when vLLM's Python is installed, the trainer itself
// on tiny dense and mixture-of-experts models (CPU).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyPatch, autoEpochs, deadlineOf, duration, estimateTrain, exportPatch, gateDecision, lessonsFrom, listRounds, localTrainerPython, noTierText, planData, TRAIN_SCRIPT, trimTools } from "../src/finetune.mjs";
import { cachedBaseDigest, computeBaseDigest } from "../src/weights.mjs";
import { readZip, writeZip } from "../src/zip.mjs";
import { tmpRoot } from "./helpers.mjs";

const sys = { role: "system", content: "You are CrowdCode." };
let clockMs = Date.parse("2026-11-01T00:00:00Z");
const cand = (over) => ({
  schema: "crowdcode-training-candidate-v1",
  run_id: `00000000-0000-0000-0000-${String(clockMs).slice(-12)}`,
  created_at: new Date((clockMs += 1000)).toISOString(),
  status: "approved",
  outcome: "kept",
  undone_at: null,
  conversation_id: "c1",
  messages: [sys, { role: "user", content: "task" }, { role: "assistant", content: "answer" }],
  ...over,
});

test("finetune: kept sessions are examples; undone or rolled back then kept is a correction", () => {
  const a = cand({ outcome: "kept-unverified", undone_at: "2026-11-01T00:00:05Z", messages: [sys, { role: "user", content: "write it" }, { role: "assistant", content: "wrong" }] });
  const b = cand({ messages: [sys, { role: "user", content: "no, like this" }, { role: "assistant", content: "right" }] });
  const c = cand({ outcome: "rolled-back", conversation_id: "c2" }); // no kept task after it: nothing
  const d = cand({ status: "candidate", conversation_id: "c3" }); // not approved: never
  const ls = lessonsFrom([b, a, c, d]);
  assert.deepEqual(ls.map((l) => l.kind).sort(), ["pair", "sft"]);
  const pair = ls.find((l) => l.kind === "pair");
  assert.equal(pair.example.prompt[1].content, "write it", "the original request is the prompt");
  assert.equal(pair.example.rejected[0].content, "wrong");
  assert.equal(pair.example.chosen[0].content, "right");
  assert.deepEqual(pair.run_ids, [a.run_id, b.run_id]);
  assert.ok(Array.isArray(pair.example.tools) && pair.example.tools.length > 0, "native tool calls: the tools are part of the prompt");
  assert.equal(lessonsFrom([cand({ text_mode: true, conversation_id: "t" })])[0].example.tools, null);
  // Same content, same id: a lesson is learned once.
  assert.equal(lessonsFrom([b])[0].id, ls.find((l) => l.kind === "sft").id);
});

test("finetune: long tool results are cut, replay keeps earlier lessons in every round", () => {
  const long = "x".repeat(10_000);
  const t = trimTools([{ role: "tool", content: long }, { role: "assistant", content: long }]);
  assert.ok(t[0].content.length < 4200 && /characters left out/.test(t[0].content));
  assert.equal(t[1].content, long, "the model's own replies are never cut");
  const L = Array.from({ length: 10 }, (_, i) => ({ id: `l${i}` }));
  const p = planData(L, new Set(["l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7"]), "seed");
  assert.deepEqual(p.fresh.map((x) => x.id), ["l8", "l9"]);
  assert.equal(p.replay.length, 4, "at least 4 earlier lessons replayed");
  assert.deepEqual(planData(L, new Set(["l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7"]), "seed").replay, p.replay, "deterministic");
});

test("finetune: time limits, durations, estimates, GPU memory", () => {
  const now = new Date(2026, 11, 1, 22, 30).getTime();
  assert.equal(new Date(deadlineOf({ until: "07:00" }, now)).getDate(), 2, "07:00 is tomorrow morning");
  assert.equal(new Date(deadlineOf({ until: "23:00" }, now)).getHours(), 23);
  assert.equal(deadlineOf({ hours: "1.5" }, now), now + 5_400_000);
  assert.equal(deadlineOf({}, now), null);
  assert.throws(() => deadlineOf({ until: "25:00" }), /--until/);
  assert.throws(() => deadlineOf({ hours: "0" }), /--hours/);
  assert.equal(duration(42), "42 s");
  assert.equal(duration(600), "10 min");
  assert.equal(duration(3900), "1 h 05 min");
  // The measured 32B speed: 142k tokens in ~2 minutes of training.
  const e = estimateTrain([2000, 4000], { coef: { a: 6.85e-4, b: 5e-8 }, load_s_per_gb: 0.7 }, { epochs: 2, sizeGb: 65.5 });
  assert.ok(Math.abs(e.train - 2 * (6.85e-4 * 6000 + 5e-8 * (4e6 + 16e6))) < 1e-9);
  assert.ok(Math.abs(e.load - 45.85) < 1e-9);
  assert.equal(estimateTrain([1000], null, { epochs: 1, sizeGb: 1 }), null, "no speed measured yet: no made-up number");
  // Per tier: a tier not run yet here is estimated from one that was (4-bit: 1.35× the BF16 time);
  // a stream larger than memory can cache adds reading the model twice per optimizer step.
  const bf16 = { coef: { a: 1e-4, b: 0 }, load_s_per_gb: 1 };
  const q = estimateTrain([1000, 1000], null, { epochs: 1, sizeGb: 10, tier: "qlora", others: { bf16 } });
  assert.ok(Math.abs(q.train - 1.35 * 0.2) < 1e-9);
  const own = estimateTrain([1000, 1000], { coef: { a: 2e-4, b: 0 } }, { epochs: 1, sizeGb: 10, tier: "qlora", others: { bf16 } });
  assert.ok(Math.abs(own.train - 0.4) < 1e-9, "its own measurement wins");
  const st = estimateTrain([1000, 1000, 1000, 1000, 1000], { coef: { a: 1e-4, b: 0 }, read_s_per_gb: 0.5 }, { epochs: 1, sizeGb: 10, tier: "stream", cached: false });
  assert.ok(Math.abs(st.train - (0.5 + 2 * 2 * 10 * 0.5)) < 1e-9, "5 items, 2 steps, each reading 10 GB twice");
  assert.equal(estimateTrain([1000], null, { epochs: 1, sizeGb: 1, tier: "cpu", others: { bf16 } }), null, "the CPU has no ratio to the GPU: measured on its first run");
  // Epochs when none are given: enough for 32 optimizer steps of 4 lessons, 2 to 16 (measured: a few steps teach nothing).
  assert.equal(autoEpochs(9), 15);
  assert.equal(autoEpochs(10), 13);
  assert.equal(autoEpochs(1), 16, "capped");
  assert.equal(autoEpochs(64), 2);
  assert.equal(autoEpochs(5000), 2, "a large round: 2 epochs as before");
  assert.equal(autoEpochs(0), 2);
  const py = spawnSync("python3", ["-c", `import importlib.util as u; s=u.spec_from_file_location("t", ${JSON.stringify(TRAIN_SCRIPT)}); m=u.module_from_spec(s); s.loader.exec_module(m); print([m.auto_epochs(n) for n in (9, 10, 1, 64, 5000, 0)])`], { encoding: "utf8" });
  if (py.status === 0) {
    assert.equal(py.stdout.trim(), "[15, 13, 16, 2, 2, 2]", "the trainer's rule is the same");
  }
  assert.match(noTierText({ tiers: [{ tier: "bf16", why: "the BF16 model on the GPU", need_gb: 70, have_gb: 20 }, { tier: "cpu", why: "on the CPU only for models up to ~8B parameters", need_gb: 1, have_gb: 30 }] }), /bf16: the BF16 model on the GPU \(needs about 70 GB, 20 GB available\); cpu: on the CPU only/);
});

test("finetune: the trainer runs in CrowdCode™'s training environment, else vLLM's Python for bf16 only", () => {
  const has = (set) => (f) => set.includes(f);
  const server = { vllm: "/v/.venv/bin/vllm" };
  assert.deepEqual(localTrainerPython(server, { trainer: "/t/venv/bin/python", exists: has(["/t/venv/bin/python", "/v/.venv/bin/python"]) }), { python: "/t/venv/bin/python", allow: null, own: true });
  assert.deepEqual(localTrainerPython(server, { trainer: "/t/venv/bin/python", exists: has(["/v/.venv/bin/python"]) }), { python: "/v/.venv/bin/python", allow: "bf16", own: false });
  assert.equal(localTrainerPython({ vllm: "vllm" }, { trainer: "/t/venv/bin/python", exists: has([]) }), null, "neither: ccode train offers to install it");
});

test("finetune: the regression gate keeps what learned without forgetting, refuses the rest", () => {
  // Items: one old correction, one new correction, one new example, two anchors.
  const items = [
    { id: "old", kind: "pair", role: "chosen" },
    { id: "old", kind: "pair", role: "rejected" },
    { id: "new", kind: "pair", role: "chosen" },
    { id: "new", kind: "pair", role: "rejected" },
    { id: "ex", kind: "sft", role: "sft" },
    { id: "a0", kind: "anchor", role: "anchor" },
    { id: "a1", kind: "anchor", role: "anchor" },
  ];
  const fresh = new Set(["new", "ex"]);
  const base = [-1, -2, -2, -1, -1.5, -0.5, -0.5];
  const current = [-0.5, -2, -2, -1, -1.5, -0.52, -0.52];
  const good = [-0.5, -2.1, -0.8, -2, -0.9, -0.53, -0.53];
  const r1 = gateDecision({ items, base, current, cand: good, fresh });
  assert.ok(r1.ok, r1.reasons.join("; "));
  assert.equal(r1.report.new_pairs.win_candidate, 1);
  // Forgot the old correction.
  const forgot = [-2.5, -2, -0.8, -2, -0.9, -0.53, -0.53];
  assert.match(gateDecision({ items, base, current, cand: forgot, fresh }).reasons.join(), /forgot earlier corrections/);
  // Drifted on general coding.
  const drift = [-0.5, -2.1, -0.8, -2, -0.9, -0.7, -0.7];
  assert.match(gateDecision({ items, base, current, cand: drift, fresh }).reasons.join(), /general coding drifted/);
  // Learned nothing new.
  const nothing = [...current];
  assert.match(gateDecision({ items, base, current, cand: nothing, fresh }).reasons.join(), /did not learn/);
  // Compaction is judged only on keeping what was there.
  assert.ok(gateDecision({ items, base, current, cand: nothing, fresh: new Set(), compactOnly: true }).ok);
});

test("finetune: zip round trip; a patch plugs into the same base and carries its lessons to another", async () => {
  const z = readZip(writeZip([{ name: "a.txt", data: Buffer.from("hello") }, { name: "dir/b.bin", data: Buffer.from([0, 1, 2, 255]) }]));
  assert.equal(z.get("a.txt")().toString(), "hello");
  assert.deepEqual([...z.get("dir/b.bin")()], [0, 1, 2, 255]);

  const root = tmpRoot("ft-patch-");
  const mk = async (name, base, weights) => {
    const state = path.join(root, name, "state");
    const config = path.join(root, name, "config");
    fs.mkdirSync(path.join(state, "training"), { recursive: true });
    fs.mkdirSync(config, { recursive: true });
    const model = path.join(root, name, base);
    fs.mkdirSync(model, { recursive: true });
    fs.writeFileSync(path.join(model, "config.json"), "{}");
    fs.writeFileSync(path.join(model, "model.safetensors"), weights);
    fs.writeFileSync(path.join(config, "config.json"), JSON.stringify({ servers: [{ name: "coder", model, port: 8000 }] }));
    await computeBaseDigest(state, model); // as `ccode models --digest` pins it
    return { env: { ...process.env, CROWDCODE_STATE_DIR: state, CROWDCODE_CONFIG_DIR: config }, state, model };
  };
  const a = await mk("a", "Base-A", "weights of A");
  // A kept round with one lesson it learned.
  const c = cand({ conversation_id: "p" });
  fs.writeFileSync(path.join(a.state, "training", `${c.run_id}.json`), JSON.stringify(c));
  const lesson = lessonsFrom([c])[0];
  const rdir = path.join(a.state, "adapters", "crowdcode-lora-r0001");
  fs.mkdirSync(rdir, { recursive: true });
  fs.writeFileSync(path.join(rdir, "adapter_config.json"), JSON.stringify({ r: 8, base_model_name_or_path: a.model }));
  fs.writeFileSync(path.join(rdir, "adapter_model.safetensors"), Buffer.from("weights"));
  fs.writeFileSync(path.join(rdir, "crowdcode-round.json"), JSON.stringify({ round: "crowdcode-lora-r0001", base: a.model, base_sha256: cachedBaseDigest(a.state, a.model), lessons_all: [lesson.id] }));
  const file = path.join(root, "round.ccpatch");
  const ex = await exportPatch(file, { env: a.env });
  assert.equal(ex.lessons, 1);

  // The same base weights elsewhere (another computer, a fresh download), and another base.
  const same = await mk("same", "Base-A", "weights of A");
  const other = await mk("other", "Base-B", "weights of B");
  const r1 = await applyPatch(file, { env: same.env });
  const r2 = await applyPatch(file, { env: other.env });
  assert.equal(r2.applied, "lessons", "another base: the lessons are kept to learn again");
  assert.equal(r2.lessons, 1);
  assert.equal(r1.applied, "adapter", "same base: plugged straight in");
  const r = listRounds(same.state).at(-1);
  assert.equal(r.name, "crowdcode-lora-r0001");
  assert.equal(fs.readFileSync(path.join(r.dir, "adapter_model.safetensors"), "utf8"), "weights");
  assert.equal(r.config.base_model_name_or_path, same.model, "pointed at this computer's copy of the base");
  assert.deepEqual(r.manifest.lessons_all, [lesson.id], "its lessons count as learned");
});

const PY = path.join(os.homedir(), "crowdcode-vllm", ".venv", "bin", "python");

test("finetune: the trainer learns on tiny dense and mixture-of-experts models, stacks rounds, compacts exactly", { skip: !fs.existsSync(PY) && "vLLM's Python is not installed here" }, () => {
  const root = tmpRoot("ft-train-");
  const made = spawnSync(
    PY,
    [
      "-c",
      `
import torch, sys
from transformers import Qwen2Config, Qwen2ForCausalLM, Qwen3MoeConfig, Qwen3MoeForCausalLM, PreTrainedTokenizerFast
from tokenizers import Tokenizer, models, pre_tokenizers
torch.manual_seed(0)
vocab = {chr(i): i - 32 for i in range(32, 127)}
specials = ["<|im_start|>", "<|im_end|>", "<|endoftext|>"]
for i, s in enumerate(specials): vocab[s] = 95 + i
t = Tokenizer(models.WordLevel(vocab=vocab, unk_token="?"))
t.pre_tokenizer = pre_tokenizers.Split("", "isolated")
tmpl = "{% for m in messages %}<|im_start|>{{ m.role }}\\n{{ m.content }}<|im_end|>\\n{% endfor %}{% if add_generation_prompt %}<|im_start|>assistant\\n{% endif %}"
tok = PreTrainedTokenizerFast(tokenizer_object=t, unk_token="?", eos_token="<|im_end|>", pad_token="<|endoftext|>")
tok.chat_template = tmpl
tok.add_special_tokens({"additional_special_tokens": specials})
kw = dict(vocab_size=128, hidden_size=32, intermediate_size=64, num_hidden_layers=2, num_attention_heads=2, num_key_value_heads=1, max_position_embeddings=2048, tie_word_embeddings=False)
for name, model in (("dense", Qwen2ForCausalLM(Qwen2Config(**kw))), ("moe", Qwen3MoeForCausalLM(Qwen3MoeConfig(**kw, moe_intermediate_size=16, num_experts=4, num_experts_per_tok=2, head_dim=16)))):
    model.to(torch.bfloat16).save_pretrained(sys.argv[1] + "/" + name)
    tok.save_pretrained(sys.argv[1] + "/" + name)
`,
      root,
    ],
    { encoding: "utf8" },
  );
  assert.equal(made.status, 0, made.stderr);
  const data = path.join(root, "data.jsonl");
  fs.writeFileSync(
    data,
    [
      { id: "s", kind: "sft", messages: [sys, { role: "user", content: "say hi" }, { role: "assistant", content: "hi there, friend" }] },
      { id: "p", kind: "pair", prompt: [sys, { role: "user", content: "2+2?" }], chosen: [{ role: "assistant", content: "4" }], rejected: [{ role: "assistant", content: "5, obviously" }] },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  const run = (args) => {
    const r = spawnSync(PY, [TRAIN_SCRIPT, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr.slice(-2000));
    return r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  };
  for (const m of ["dense", "moe"]) {
    const ev = run(["train", "--base", path.join(root, m), "--data", data, "--out", path.join(root, `${m}-r1`), "--cpu", "--epochs", "30", "--accum", "1", "--lr", "5e-3"]);
    const done = ev.at(-1);
    assert.equal(done.status, "ok");
    assert.ok(done.loss_last < done.loss_first, `${m}: it learns (${done.loss_first} → ${done.loss_last})`);
    const cfg = JSON.parse(fs.readFileSync(path.join(root, `${m}-r1`, "adapter_config.json"), "utf8"));
    assert.deepEqual(cfg.target_modules, m === "moe" ? ["k_proj", "o_proj", "q_proj", "v_proj"] : ["down_proj", "gate_proj", "k_proj", "o_proj", "q_proj", "up_proj", "v_proj"], `${m}: experts and routers stay frozen`);
    assert.ok(ev.some((e) => e.event === "progress" && typeof e.eta_s === "number"), "progress carries an ETA");
  }
  // A second round on top: the adapter holds both, rank 16.
  const ev2 = run(["train", "--base", path.join(root, "dense"), "--data", data, "--out", path.join(root, "dense-r2"), "--prev", path.join(root, "dense-r1"), "--cpu", "--epochs", "4", "--accum", "1", "--lr", "5e-3"]);
  assert.equal(ev2.at(-1).rank, 16);
  const overlaps = ev2.filter((e) => e.event === "progress" && e.overlap != null).map((e) => e.overlap);
  assert.ok(overlaps.every((x) => x < 0.05), `the new round stays out of the earlier round's directions (${overlaps})`);
  // Compaction keeps the change (rank 16 → at most 16, all of it kept).
  const c = run(["compact", "--adapter", path.join(root, "dense-r2"), "--out", path.join(root, "dense-c"), "--max-rank", "16", "--energy", "0.9999"]);
  assert.ok(c.at(-1).energy_kept_min > 0.999);
  const m = run(["meter", "--adapter", path.join(root, "dense-c")]);
  assert.equal(m[0].event, "meter");
});

test("training: the candidates are numbered; approve by number, range, run id or all; the picker saves on Enter", async () => {
  const { describe, parseSelection, trainingCommand } = await import("../src/training-review.mjs");
  const { PassThrough } = await import("node:stream");
  assert.deepEqual(parseSelection("1-3 5,7", 9), [1, 2, 3, 5, 7]);
  assert.throws(() => parseSelection("0", 3), /1 to 3/);
  assert.throws(() => parseSelection("x", 3), /not a number/);
  const root = tmpRoot("ft-pick-");
  const state = path.join(root, "state");
  fs.mkdirSync(path.join(state, "training"), { recursive: true });
  const bad = cand({ status: "candidate", conversation_id: "k", undone_at: "2026-11-02T00:00:00Z", task: "make it fast" });
  const good = cand({ status: "candidate", conversation_id: "k", task: "no, use a Map" });
  const other = cand({ status: "candidate", conversation_id: "z", task: "write docs" });
  const dropped = { schema: "crowdcode-training-candidate-v1", run_id: "00000000-0000-0000-0000-00000000dead", created_at: "2026-11-03T00:00:00Z", status: "dropped", kinds: ["aws-key"] };
  for (const c of [bad, good, other, dropped]) {
    fs.writeFileSync(path.join(state, "training", `${c.run_id}.json`), JSON.stringify(c));
  }
  // Its own config, with the coder where nothing answers: a model running on this
  // computer must not label the test's sessions (it is slow, and not the test's).
  const config = path.join(root, "config");
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, "config.json"), JSON.stringify({ servers: [{ name: "none", url: "http://127.0.0.1:9/v1" }] }));
  const env = { ...process.env, CROWDCODE_CONFIG_DIR: config };
  const rows = describe([bad, good, other, dropped]);
  assert.match(rows[0].result, /undone → corrected by #2/);
  assert.match(rows[1].result, /the correction of #1/);
  assert.match(rows[3].result, /dropped/);
  const io = () => {
    const out = new PassThrough();
    let text = "";
    out.on("data", (b) => (text += b));
    return { out, text: () => text };
  };
  const run = async (args, input = null) => {
    const o = io();
    const stdin = new PassThrough();
    if (input !== null) {
      stdin.isTTY = true;
      o.out.isTTY = true;
    }
    const p = trainingCommand(args, { env, stateDir: state, stdin, stdout: o.out, stderr: o.out });
    if (input !== null) {
      for (const line of input) {
        await new Promise((r) => setTimeout(r, 30));
        stdin.write(`${line}\n`);
      }
    }
    return { code: await p, text: o.text() };
  };
  let r = await run(["approve", "1-2"]);
  assert.equal(r.code, 0);
  assert.match(r.text, /1 correction\(s\) \+ 1 example\(s\)/);
  r = await run(["list"]);
  assert.match(r.text, /✓ {3}1 .*make it fast/);
  r = await run(["revoke", bad.run_id]);
  assert.match(r.text, /revoked #1/);
  // The picker: tick 3, untick 2, look at 1, then Enter saves.
  r = await run(["review"], ["3", "2", "s 1", ""]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /asked: {3}make it fast/);
  assert.match(r.text, /saved \(2 change\(s\)\)/);
  const now = describe(JSON.parse(JSON.stringify([bad, good, other].map((c) => JSON.parse(fs.readFileSync(path.join(state, "training", `${c.run_id}.json`), "utf8"))))));
  assert.deepEqual(now.map((x) => x.c.status), ["candidate", "candidate", "approved"]);
  // A credential-holding session can never be ticked.
  r = await run(["approve", "4"]);
  assert.equal(r.code, 1);
  r = await run(["forget", "3"]);
  assert.ok(!fs.existsSync(path.join(state, "training", `${other.run_id}.json`)));
});

test("taxonomy: fixed fields and topics with stable ids; labels parse to them; adapters are labeled by topic", async () => {
  const { TAXONOMY, TOPICS, resolveTopics, adapterLabels, topicLabel } = await import("../src/taxonomy.mjs");
  const { parseLabel, isLabeled, sessionDigest } = await import("../src/labels.mjs");
  const ids = TOPICS.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length, "topic ids are unique");
  assert.ok(ids.every((id) => /^[a-z0-9]+\.[a-z0-9]+$/.test(id)));
  assert.ok(TAXONOMY.length >= 15 && TOPICS.length >= 80, "covers far more than coding");
  for (const must of ["software.general", "physics.quantum", "math.probability", "chemistry.organic", "life.bioinformatics", "business.finance", "writing.creative", "security.offensive", "other.other"]) {
    assert.ok(ids.includes(must), must);
  }
  assert.deepEqual(resolveTopics("physics.quantum"), ["physics.quantum"]);
  assert.ok(resolveTopics("physics").length > 5 && resolveTopics("Physics").every((x) => x.startsWith("physics.")));
  assert.ok(resolveTopics("quantum").includes("physics.quantum"));
  assert.equal(resolveTopics("zzzz"), null);
  assert.equal(topicLabel("physics.quantum"), "Physics › quantum physics");
  assert.deepEqual(parseLabel('Sure: {"summary": "Wrote a pendulum solver.", "topic": "physics.mechanics"}'), { summary: "Wrote a pendulum solver.", topic: "physics.mechanics" });
  assert.equal(parseLabel('{"summary": "x", "topic": "quantum"}').topic, "physics.quantum", "a near miss resolves");
  assert.equal(parseLabel('{"summary": "x", "topic": "basket weaving"}').topic, "other.other");
  assert.equal(parseLabel("no json"), null);
  assert.equal(parseLabel('{"summary": "Fixed the pager.", "kind": "bugfix", "topic": "software.general"}').kind, "bugfix", "the kind of work, for the benchmark's weights");
  assert.equal(parseLabel('{"summary": "x", "kind": "gardening", "topic": "software.general"}').kind, undefined, "only the fixed kinds");
  assert.ok(isLabeled({ label: { taxonomy: "crowdcode-taxonomy-v1", topic: "math.logic" } }));
  assert.ok(!isLabeled({ label: { category: "physics" } }), "labels from an older list are made again");
  assert.match(sessionDigest(cand({ task: "fix it", files_changed: ["a.py"] })), /Request: fix it\nFiles changed: a.py/);
  const L = adapterLabels(["physics.quantum", "physics.quantum", "physics.mechanics", "software.general", "nonsense"]);
  assert.equal(L.taxonomy, "crowdcode-taxonomy-v1");
  assert.deepEqual(L.domains.map((d) => [d.id, d.lessons]), [["physics", 3], ["software", 1], ["other", 1]]);
  assert.equal(L.topics[0].id, "physics.quantum");
  assert.equal(L.topics[0].share, 0.4);
});

test("finetune: replay is balanced across fields; --category picks a field's new lessons", () => {
  const mk = (id, category) => ({ id, category });
  const old = [...Array.from({ length: 8 }, (_, i) => mk(`s${i}`, "software.general")), mk("p0", "physics.quantum"), mk("m0", "math.logic")];
  const L = [...old, mk("n1", "physics.mechanics"), mk("n2", "software.backend")];
  const p = planData(L, new Set(old.map((l) => l.id)), "x");
  assert.equal(p.replay.length, 4);
  const fields = p.replay.map((l) => l.category.split(".")[0]).sort();
  assert.deepEqual([...new Set(fields)].sort(), ["math", "physics", "software"], "every field is replayed, not only the big one");
  const q = planData(L, new Set(old.map((l) => l.id)), "x", new Set(["physics.mechanics", "physics.quantum"]));
  assert.deepEqual(q.fresh.map((l) => l.id), ["n1"]);
});

test("finetune: a lesson keeps its identity when CrowdCode™'s tools change; recorded tools are used", () => {
  const c = cand({ conversation_id: "keep" });
  const a = lessonsFrom([c], { tools: [{ type: "function", function: { name: "read_file" } }] })[0];
  const b = lessonsFrom([c], { tools: [{ type: "function", function: { name: "read_file" } }, { type: "function", function: { name: "search" } }] })[0];
  assert.equal(a.id, b.id, "same sessions, same lesson");
  const withTools = lessonsFrom([{ ...c, tools: [{ type: "function", function: { name: "old_tool" } }] }])[0];
  assert.equal(withTools.example.tools[0].function.name, "old_tool", "rendered with the tools the model was offered then");
});

test("finetune: answers the person called wrong are rejected attempts, each paired with the answer finally accepted", () => {
  const note = { role: "system", content: "CrowdCode™: the person says your previous answer is wrong. Treat it as a failed check." };
  const a = cand({ conversation_id: "w", contradicted_at: "2026-11-01T00:01:00Z", messages: [sys, { role: "user", content: "what does the company do?" }, { role: "assistant", content: "industrial IoT" }] });
  const b = cand({ conversation_id: "w", contradicted_at: "2026-11-01T00:02:00Z", messages: [sys, { role: "user", content: "completely wrong" }, note, { role: "assistant", content: "industrial IoT, again" }] });
  const c = cand({ conversation_id: "w", messages: [sys, { role: "user", content: "stop lying" }, note, { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "web_search", arguments: "{}" } }] }, { role: "tool", tool_call_id: "1", content: "results" }, { role: "assistant", content: "the found answer" }] });
  const ls = lessonsFrom([a, b, c]);
  assert.deepEqual(ls.map((l) => l.kind).sort(), ["pair", "pair", "sft"], "a wrong answer is never an example to copy");
  for (const p of ls.filter((l) => l.kind === "pair")) {
    assert.equal(p.example.prompt[1].content, "what does the company do?", "the original question is the prompt");
    assert.ok(!JSON.stringify(p.example.chosen).includes("previous answer is wrong"), "CrowdCode's note is not part of the answer");
    assert.equal(p.example.chosen.at(-1).content, "the found answer");
  }
  assert.deepEqual(ls.filter((l) => l.kind === "pair").map((l) => l.example.rejected.at(-1).content), ["industrial IoT", "industrial IoT, again"]);
});

test("markContradicted: the run is marked with the person's words", async () => {
  const { markContradicted, readCandidate, trainingDir } = await import("../src/training.mjs");
  const stateDir = tmpRoot();
  const id = "00000000-0000-0000-0000-000000000001";
  assert.equal(markContradicted(stateDir, id, "wrong"), false, "no candidate: nothing to mark");
  fs.writeFileSync(path.join(trainingDir(stateDir), `${id}.json`), JSON.stringify(cand({ run_id: id })));
  assert.equal(markContradicted(stateDir, id, "it's completely wrong"), true);
  const r = readCandidate(stateDir, id);
  assert.ok(r.contradicted_at);
  assert.equal(r.contradicted_by, "it's completely wrong");
});

test("finetune: reasoning chat templates (a thought opened in the prompt) still give the replies to learn", { skip: !fs.existsSync(PY) && "vLLM's Python is not installed here" }, () => {
  const root = tmpRoot("ft-think-");
  const made = spawnSync(
    PY,
    [
      "-c",
      `
import sys
from transformers import PreTrainedTokenizerFast
from tokenizers import Tokenizer, models, pre_tokenizers
vocab = {chr(i): i - 32 for i in range(32, 127)}
specials = ["<|im_start|>", "<|im_end|>", "<think>", "</think>"]
for i, s in enumerate(specials): vocab[s] = 95 + i
t = Tokenizer(models.WordLevel(vocab=vocab, unk_token="?"))
t.pre_tokenizer = pre_tokenizers.Split("", "isolated")
tmpl = "{% for m in messages %}<|im_start|>{{ m.role }}\\n{% if m.role == 'assistant' %}<think></think>{% endif %}{{ m.content }}<|im_end|>\\n{% endfor %}{% if add_generation_prompt %}<|im_start|>assistant\\n<think>\\n{% endif %}"
tok = PreTrainedTokenizerFast(tokenizer_object=t, unk_token="?", eos_token="<|im_end|>")
tok.chat_template = tmpl
tok.add_special_tokens({"additional_special_tokens": specials})
tok.save_pretrained(sys.argv[1])
`,
      root,
    ],
    { encoding: "utf8" },
  );
  assert.equal(made.status, 0, made.stderr);
  const data = path.join(root, "data.jsonl");
  fs.writeFileSync(data, `${JSON.stringify({ id: "s", kind: "sft", messages: [sys, { role: "user", content: "hi" }, { role: "assistant", content: "hello" }] })}\n`);
  const out = path.join(root, "items.jsonl");
  const r = spawnSync(PY, [TRAIN_SCRIPT, "tokenize", "--base", root, "--data", data, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const [item] = fs.readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(item, "the example is kept");
  const learned = item.ids.filter((_, i) => item.mask[i]).length;
  assert.equal(learned, 8, "learned: </think> (one token), hello (5), <|im_end|> and the newline");
});
