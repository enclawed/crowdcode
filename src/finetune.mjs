// Fine-tuning (DESIGN.md section 10.2): `ccode train`, run when the person
// chooses (overnight, during the day when they are not coding, or on another
// computer with --on). The person is the adversary who teaches the model:
//
// - Lessons come from approved sessions (training.mjs): a task the person kept
//   is an example to learn; a task they undid (/undo) or that was rolled back,
//   followed in the same conversation by one they kept, is a correction (a
//   preference pair: the rejected attempt, the accepted one, for the same task).
// - Each round is a LoRA adapter on the pinned base, never a new base: the
//   weights' change is kept apart from the model, as a patch (an adapter that
//   holds every round so far). The base never changes, so removing the adapter
//   gives the original model back, bit for bit.
// - Forgetting (the adapter's room is finite) is handled four ways: replay
//   (each round also trains on a sample of earlier lessons); orthogonal
//   rounds (new learning in directions the earlier rounds do not use); the
//   regression gate (a round is used only if vLLM, scoring with it, shows it
//   still knows the earlier lessons and drifted little on general coding);
//   compaction (when the adapter's rank fills up, it is folded by SVD into
//   fewer directions, then gated like any round).
// - vLLM runs the model throughout (serving, the gate, loading the result);
//   scripts/crowdcode-train.py, in vLLM's own Python environment, does only
//   the gradient step vLLM cannot do.
// - `ccode patch export` puts a round in one file with its lessons: on the same
//   base it plugs straight in; on another base its lessons are learned again.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSmi } from "./hardware.mjs";
import { claimSession, removeSession, trackChild, writeFileAtomic } from "./lifecycle.mjs";
import { ADAPTER_NAME, chat } from "./model-client.mjs";
import { loadServers, otherUsers, shq, ssh, startServers, stopIdleServers } from "./servers.mjs";
import { ensurePrivateDir, stateDirOf, stateDirReal } from "./state.mjs";
import { openAiTools } from "./tools.mjs";
import { categoryOf } from "./labels.mjs";
import { adapterLabels, domainOf, resolveTopics, TAXONOMY } from "./taxonomy.mjs";
import { listCandidates } from "./training.mjs";
import { adapterDigest, cachedBaseDigest, computeBaseDigest } from "./weights.mjs";
import { readZip, writeZip } from "./zip.mjs";

const INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TRAIN_SCRIPT = path.join(INSTALL_DIR, "scripts", "crowdcode-train.py");

export const DEFAULTS = { rank: 8, epochs: 2, maxLen: 8192, maxRank: 64, compactTo: 32 };
/** The regression gate's limits (mean log-probability per token, nats; win rates as fractions). */
export const GATE = { anchorDrift: 0.05, anchorDriftTotal: 0.15, oldWinDrop: 0.05, oldLpDrop: 0.05, maxLessons: 300 };
const MAX_TOOL_CHARS = 4000;
const MANIFEST = "crowdcode-round.json";
export const PATCH_SCHEMA = "crowdcode-patch-v1";

const sha = (x) => createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------- lessons

/** Long tool results (files read, command output) cut to head and tail: context, not what is learned. */
export function trimTools(messages, max = MAX_TOOL_CHARS) {
  return messages.map((m) => {
    if (m.role !== "tool" || typeof m.content !== "string" || m.content.length <= max) {
      return m;
    }
    const half = Math.floor(max / 2);
    return { ...m, content: `${m.content.slice(0, half)}\n[… ${m.content.length - max} characters left out …]\n${m.content.slice(-half)}` };
  });
}

function lesson(kind, runIds, ex, c) {
  const example = { kind, ...ex };
  // A lesson is the same lesson whatever CrowdCode™'s tools look like today: its identity is the sessions it comes from.
  return { id: sha({ kind, runIds }).slice(0, 16), kind, run_ids: runIds, created_at: c.created_at, task: c.task ?? null, category: categoryOf(c), example };
}

/**
 * Lessons from the approved training candidates: { id, kind: "sft" | "pair", run_ids, example }.
 * A kept task is an example; an undone or rolled-back task followed in the same
 * conversation by a kept one is a correction (the kept answer preferred over the
 * rejected one, for the original request).
 */
export function lessonsFrom(candidates, { tools = openAiTools() } = {}) {
  const ok = candidates.filter((c) => c.status === "approved" && Array.isArray(c.messages) && c.messages.length >= 3);
  const good = (c) => (c.outcome === "kept" || c.outcome === "kept-unverified") && !c.undone_at;
  const bad = (c) => c.outcome === "rolled-back" || Boolean(c.undone_at);
  // The tools the model was offered in that session (recorded with it), else today's.
  const toolsOf = (c) => (c.text_mode ? null : (c.tools ?? tools));
  const byConv = new Map();
  for (const c of ok) {
    const k = c.conversation_id ?? `run:${c.run_id}`;
    if (!byConv.has(k)) {
      byConv.set(k, []);
    }
    byConv.get(k).push(c);
  }
  const out = [];
  for (const runs of byConv.values()) {
    runs.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    runs.forEach((c, i) => {
      if (good(c)) {
        out.push(lesson("sft", [c.run_id], { messages: trimTools(c.messages), tools: toolsOf(c) }, c));
      }
      const next = runs[i + 1];
      if (bad(c) && next && good(next) && c.messages.length > 2 && next.messages.length > 2) {
        out.push(lesson("pair", [c.run_id, next.run_id], { prompt: trimTools(c.messages.slice(0, 2)), rejected: trimTools(c.messages.slice(2)), chosen: trimTools(next.messages.slice(2)), tools: toolsOf(c) }, next));
      }
    });
  }
  return out;
}

const importedDir = (stateDir) => ensurePrivateDir(path.join(stateDir, "training", "imported"));

/** Lessons imported from patches made on another base (learned again here). */
export function importedLessons(stateDir) {
  const out = [];
  for (const f of fs.readdirSync(importedDir(stateDir)).filter((n) => n.endsWith(".jsonl")).sort()) {
    for (const line of fs.readFileSync(path.join(importedDir(stateDir), f), "utf8").split("\n")) {
      if (line.trim()) {
        const l = JSON.parse(line);
        if (l?.id && l.example) {
          out.push(l);
        }
      }
    }
  }
  return out;
}

export function allLessons(stateDir) {
  const seen = new Set();
  return [...lessonsFrom(listCandidates(stateDir)), ...importedLessons(stateDir)].filter((l) => !seen.has(l.id) && seen.add(l.id));
}

/** A deterministic sample (the same lessons replayed for the same inputs), even across categories. */
function sample(list, k, seed) {
  const order = (xs) => [...xs].sort((a, b) => sha(`${seed}:${a.id}`).localeCompare(sha(`${seed}:${b.id}`)));
  const byCat = new Map();
  for (const l of order(list)) {
    const c = domainOf(l.category) ?? "unlabeled";
    if (!byCat.has(c)) {
      byCat.set(c, []);
    }
    byCat.get(c).push(l);
  }
  // Round robin over the categories: a field with few lessons is replayed as often as a big one.
  const queues = [...byCat.keys()].sort().map((c) => byCat.get(c));
  const out = [];
  while (out.length < k && queues.some((q) => q.length)) {
    for (const q of queues) {
      if (q.length && out.length < k) {
        out.push(q.shift());
      }
    }
  }
  return out;
}

/**
 * What a round trains on: the lessons not learned yet (of `categories`, when given),
 * plus as many earlier ones replayed (at least 4), from every category alike.
 */
export function planData(lessons, learned, seed = "", categories = null) {
  const fresh = lessons.filter((l) => !learned.has(l.id) && (!categories || categories.has(l.category ?? "unlabeled")));
  const old = lessons.filter((l) => learned.has(l.id));
  const replay = sample(old, Math.min(old.length, Math.max(4, fresh.length)), seed);
  return { fresh, replay };
}

/** "Physics 8, Software engineering 3" (by field) */
export function byCategory(lessons) {
  const m = new Map();
  for (const l of lessons) {
    const d = TAXONOMY.find((x) => x.id === domainOf(l.category))?.name ?? "unlabeled";
    m.set(d, (m.get(d) ?? 0) + 1);
  }
  return [...m].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(", ");
}

// ---------------------------------------------------------------- rounds

export const adaptersDir = (stateDir) => ensurePrivateDir(path.join(stateDir, "adapters"));

/** The kept rounds, oldest first: [{ name, n, dir, manifest, config }]. */
export function listRounds(stateDir) {
  const dir = adaptersDir(stateDir);
  return fs
    .readdirSync(dir)
    .map((name) => ({ name, n: Number(ADAPTER_NAME.exec(name)?.[1] ?? NaN) }))
    .filter((r) => Number.isFinite(r.n) && fs.existsSync(path.join(dir, r.name, "adapter_config.json")))
    .map((r) => ({ ...r, dir: path.join(dir, r.name), manifest: readJson(path.join(dir, r.name, MANIFEST)), config: readJson(path.join(dir, r.name, "adapter_config.json")) }))
    .sort((a, b) => a.n - b.n);
}

const nextRoundName = (stateDir) => `crowdcode-lora-r${String(Math.max(0, ...listRounds(stateDir).map((r) => r.n)) + 1).padStart(4, "0")}`;

/** The newest round made on this base (its adapter_config names it), or null. */
export function newestRound(stateDir, base) {
  const same = listRounds(stateDir).filter((r) => r.manifest?.base === base || r.config?.base_model_name_or_path === base);
  return same.at(-1) ?? null;
}

// ---------------------------------------------------------------- time

export function duration(secs) {
  const s = Math.max(0, Math.round(secs));
  if (s < 90) {
    return `${s} s`;
  }
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

export const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);

/** --until HH:MM (the next such time) or --hours N: a deadline in ms, or null. */
export function deadlineOf({ until, hours }, now = Date.now()) {
  if (hours !== undefined) {
    const h = Number(hours);
    if (!(h > 0)) {
      throw new Error("--hours must be a positive number");
    }
    return now + h * 3600_000;
  }
  if (until !== undefined) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(until);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
      throw new Error("--until must be a time like 07:00");
    }
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() <= now) {
      d.setDate(d.getDate() + 1);
    }
    return d.getTime();
  }
  return null;
}

/** Training time for these sequences (token counts) from a measured speed record, or null. */
export function estimateTrain(seqTokens, speed, { epochs, sizeGb }) {
  if (!speed?.coef) {
    return null;
  }
  const { a, b, c = 0 } = speed.coef;
  const per = seqTokens.reduce((s, t) => s + c + a * t + b * t * t, 0);
  return { load: sizeGb * (speed.load_s_per_gb ?? 1), train: per * epochs, save: 10 };
}

/** The gate's time from the last gate's measurements (or cautious defaults). */
export function estimateGate(tokens, gs, { anchorsCached }) {
  return { start: gs?.start_s ?? 150, anchors: anchorsCached ? 0 : (gs?.anchors_s ?? 90), tokenize: 15, score: (3 * tokens) / (gs?.prefill_tok_s ?? 6000) };
}

// ---------------------------------------------------------------- where training runs

function pythonOf(vllm) {
  return vllm && vllm.includes("/") ? `${path.posix.dirname(vllm)}/python` : "python3";
}

function filteredTail(lines, n = 12) {
  return lines.filter((l) => l.trim() && !/warn|Loading weights|it\/s\]/i.test(l)).slice(-n).join("\n");
}

/** This computer. */
function localRunner(server, stateDir, id) {
  const work = ensurePrivateDir(path.join(ensurePrivateDir(path.join(stateDir, "training", "work")), id));
  return {
    remote: false,
    where: "this computer",
    work,
    adapters: adaptersDir(stateDir),
    cache: ensurePrivateDir(path.join(stateDir, "training")),
    python: pythonOf(server.vllm),
    script: TRAIN_SCRIPT,
    async init() {},
    async put(local, dest) {
      if (path.resolve(local) !== path.resolve(dest)) {
        fs.copyFileSync(local, dest);
      }
    },
    async get(src, local) {
      if (path.resolve(local) !== path.resolve(src)) {
        fs.copyFileSync(src, local);
      }
    },
    async read(file) {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return null;
      }
    },
    async exec(cmd) {
      return new Promise((resolve) => {
        const c = spawn("bash", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        c.stdout.on("data", (b) => (stdout += b));
        c.stderr.on("data", (b) => (stderr += b));
        c.on("error", (err) => resolve({ ok: false, stdout, stderr: err.message }));
        c.on("close", (code) => resolve({ ok: code === 0, stdout, stderr }));
      });
    },
    async sizeGb(dir) {
      return fs.readdirSync(dir).filter((f) => f.endsWith(".safetensors")).reduce((s, f) => s + fs.statSync(path.join(dir, f)).size, 0) / 1e9;
    },
    /** Run the trainer; onEvent gets each JSON progress line. Resolves { code, tail }. */
    run(args, onEvent, signal) {
      return new Promise((resolve) => {
        const errLog = fs.openSync(path.join(work, "train.err"), "a", 0o600);
        const child = trackChild(spawn(this.python, [this.script, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TOKENIZERS_PARALLELISM: "false", PYTHONUNBUFFERED: "1" } }));
        const errLines = [];
        let buf = "";
        child.stdout.on("data", (b) => {
          buf += b;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (line.startsWith("{")) {
              try {
                onEvent(JSON.parse(line));
              } catch {
                // not an event
              }
            }
          }
        });
        child.stderr.on("data", (b) => {
          fs.writeSync(errLog, b);
          errLines.push(...String(b).split(/\r|\n/));
          errLines.splice(0, Math.max(0, errLines.length - 200));
        });
        const stop = () => child.kill("SIGTERM");
        signal?.addEventListener("abort", stop, { once: true });
        child.on("error", (err) => resolve({ code: -1, tail: err.message }));
        child.on("close", (code) => {
          signal?.removeEventListener("abort", stop);
          fs.closeSync(errLog);
          resolve({ code: code ?? -1, tail: filteredTail(errLines) });
        });
      });
    },
    async cleanup() {
      fs.rmSync(work, { recursive: true, force: true });
    },
  };
}

/** Another computer, over SSH (the server's "ssh" entry): the trainer runs detached there and is polled. */
function remoteRunner(server, id) {
  const sh = (cmd, input = null) => ssh(server, cmd, input);
  const r = {
    remote: true,
    where: server.ssh,
    python: pythonOf(server.vllm),
    async init() {
      const x = await sh('printf "%s\\n%s\\n" "$HOME" "${XDG_STATE_HOME:-$HOME/.local/state}"');
      if (!x.ok) {
        throw new Error(`cannot reach ${server.ssh} over SSH: ${x.stderr.trim()}`);
      }
      const [home, state] = x.stdout.trim().split("\n");
      r.cache = `${home}/.cache/crowdcode/train`;
      r.work = `${r.cache}/${id}`;
      r.adapters = `${state}/crowdcode/adapters`;
      r.script = `${r.work}/crowdcode-train.py`;
      const m = await sh(`mkdir -p ${shq(r.work)} ${shq(r.adapters)} && chmod 700 ${shq(r.cache)} ${shq(r.work)}`);
      if (!m.ok) {
        throw new Error(`${server.ssh}: ${m.stderr.trim()}`);
      }
      await r.put(TRAIN_SCRIPT, r.script);
    },
    async put(local, dest) {
      const x = await sh(`cat > ${shq(dest)}`, fs.readFileSync(local));
      if (!x.ok) {
        throw new Error(`copying to ${server.ssh}:${dest}: ${x.stderr.trim()}`);
      }
    },
    get(src, local) {
      return new Promise((resolve, reject) => {
        const c = spawn("ssh", [...server.sshArgs, "-o", "BatchMode=yes", server.ssh, `cat ${shq(src)}`], { stdio: ["ignore", "pipe", "pipe"] });
        const out = fs.createWriteStream(local, { mode: 0o600 });
        let err = "";
        c.stdout.pipe(out);
        c.stderr.on("data", (b) => (err += b));
        c.on("close", (code) => out.end(() => (code === 0 ? resolve() : reject(new Error(`copying ${server.ssh}:${src}: ${err.trim()}`)))));
      });
    },
    async read(file) {
      const x = await sh(`cat ${shq(file)} 2>/dev/null`);
      return x.ok ? x.stdout : null;
    },
    exec: (cmd) => sh(cmd),
    async sizeGb(dir) {
      const x = await sh(`cat ${shq(dir)}/*.safetensors 2>/dev/null | wc -c`);
      return Number(x.stdout.trim()) / 1e9;
    },
    async run(args, onEvent, signal) {
      const inner = `${shq(r.python)} ${shq(r.script)} ${args.map(shq).join(" ")} > events.jsonl 2> train.err < /dev/null; echo $? > exit.code`;
      const x = await sh(`cd ${shq(r.work)} && rm -f exit.code && (setsid nohup bash -c ${shq(inner)} > /dev/null 2>&1 < /dev/null & echo PID $!)`);
      const pid = Number(/PID (\d+)/.exec(x.stdout)?.[1]);
      if (!pid) {
        return { code: -1, tail: x.stderr.trim() || "could not start the trainer" };
      }
      let seen = 0;
      let aborted = false;
      const stop = () => {
        aborted = true;
        sh(`kill -TERM -- -${pid} 2>/dev/null`);
      };
      signal?.addEventListener("abort", stop, { once: true });
      try {
        for (;;) {
          const p = await sh(`cd ${shq(r.work)} && tail -n +${seen + 1} events.jsonl 2>/dev/null; echo __END__; cat exit.code 2>/dev/null`);
          const [lines, code] = p.stdout.split("__END__\n");
          for (const line of lines.split("\n").filter(Boolean)) {
            seen++;
            if (line.startsWith("{")) {
              try {
                onEvent(JSON.parse(line));
              } catch {
                // a partial line: read again next time
                seen--;
                break;
              }
            }
          }
          if (code?.trim()) {
            const t = await sh(`tail -n 60 ${shq(`${r.work}/train.err`)}`);
            return { code: Number(code.trim()), tail: filteredTail(t.stdout.split("\n")) };
          }
          if (aborted) {
            return { code: 130, tail: "stopped" };
          }
          await new Promise((res) => setTimeout(res, 3000));
        }
      } finally {
        signal?.removeEventListener("abort", stop);
      }
    },
    async cleanup() {
      await sh(`rm -rf ${shq(r.work)}`);
    },
  };
  return r;
}

async function gpuOf(runner) {
  const x = await runner.exec("nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv,noheader,nounits 2>/dev/null | head -n 1");
  const g = parseSmi(x.stdout)[0];
  if (!g) {
    return null;
  }
  if (g.totalMb != null) {
    return { name: g.name, totalGb: g.totalMb / 1024, freeGb: (g.totalMb - (g.usedMb ?? 0)) / 1024 };
  }
  // Unified memory (DGX Spark): the GPU has what the system has free.
  const m = await runner.exec("awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} END {print t, a}' /proc/meminfo 2>/dev/null");
  const [t, a] = String(m.stdout).trim().split(/\s+/).map(Number);
  return t > 0 && a >= 0 ? { name: g.name, totalGb: t / 2 ** 20, freeGb: a / 2 ** 20 } : null;
}

/** GPU memory training needs (measured on a 32B model: weights + ~5 GB + ~0.7 MB per token of the longest example). */
export const neededGb = (sizeGb, maxTokens) => sizeGb + 6.5 + 0.0007 * maxTokens;

// ---------------------------------------------------------------- the gate (vLLM)

/** Log-probabilities of each item's reply tokens under `model`, scored by vLLM (prompt_logprobs). */
export async function scoreItems(baseUrl, model, items, { concurrency = 8, signal = null, onTokens = null, fetchImpl = fetch } = {}) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) {
        return;
      }
      const it = items[i];
      const r = await fetchImpl(`${baseUrl}/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, prompt: it.ids, max_tokens: 1, temperature: 0, prompt_logprobs: 0 }),
        signal,
      });
      if (!r.ok) {
        throw new Error(`vLLM scoring with ${model}: ${r.status} ${(await r.text()).slice(0, 300)}`);
      }
      const pl = (await r.json()).choices?.[0]?.prompt_logprobs;
      if (!Array.isArray(pl)) {
        throw new Error("vLLM returned no prompt_logprobs");
      }
      let sum = 0;
      let n = 0;
      for (let t = 1; t < it.ids.length; t++) {
        if (it.mask[t]) {
          const e = pl[t]?.[String(it.ids[t])];
          if (e && Number.isFinite(e.logprob)) {
            sum += e.logprob;
            n++;
          }
        }
      }
      out[i] = n ? sum / n : null;
      onTokens?.(it.ids.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Does the candidate round pass? `items` (gate items: id, kind, role, replay) and, per model,
 * the mean log-probability of each item's reply. `fresh`: ids of this round's new lessons.
 * Returns { ok, reasons, report }.
 */
export function gateDecision({ items, base, current, cand, fresh, limits = GATE, compactOnly = false }) {
  const byLesson = new Map();
  items.forEach((it, i) => {
    if (!byLesson.has(it.id)) {
      byLesson.set(it.id, { id: it.id, kind: it.kind, idx: {} });
    }
    byLesson.get(it.id).idx[it.role] = i;
  });
  const metric = (scores, l) => {
    if (l.kind === "pair") {
      const c = scores[l.idx.chosen];
      const r = scores[l.idx.rejected];
      return c == null || r == null ? null : c - r;
    }
    return scores[l.idx[l.kind]] ?? null;
  };
  const group = (pred) => [...byLesson.values()].filter(pred);
  const anchors = group((l) => l.kind === "anchor");
  const oldPairs = group((l) => l.kind === "pair" && !fresh.has(l.id));
  const oldSft = group((l) => l.kind === "sft" && !fresh.has(l.id));
  const newPairs = group((l) => l.kind === "pair" && fresh.has(l.id));
  const newSft = group((l) => l.kind === "sft" && fresh.has(l.id));
  const avg = (scores, ls) => mean(ls.map((l) => metric(scores, l)).filter((x) => x != null));
  const win = (scores, ls) => mean(ls.map((l) => metric(scores, l)).filter((x) => x != null).map((m) => (m > 0 ? 1 : 0)));
  const report = {
    anchors: { n: anchors.length, base: avg(base, anchors), current: avg(current, anchors), candidate: avg(cand, anchors) },
    old_pairs: { n: oldPairs.length, win_current: win(current, oldPairs), win_candidate: win(cand, oldPairs) },
    old_examples: { n: oldSft.length, current: avg(current, oldSft), candidate: avg(cand, oldSft) },
    new_pairs: { n: newPairs.length, win_current: win(current, newPairs), win_candidate: win(cand, newPairs), margin_current: avg(current, newPairs), margin_candidate: avg(cand, newPairs) },
    new_examples: { n: newSft.length, current: avg(current, newSft), candidate: avg(cand, newSft) },
  };
  const reasons = [];
  const a = report.anchors;
  if (a.n && a.current != null && a.candidate != null && a.current - a.candidate > limits.anchorDrift) {
    reasons.push(`general coding drifted ${(a.current - a.candidate).toFixed(3)} nats/token from the current model (limit ${limits.anchorDrift})`);
  }
  if (a.n && a.base != null && a.candidate != null && a.base - a.candidate > limits.anchorDriftTotal) {
    reasons.push(`general coding drifted ${(a.base - a.candidate).toFixed(3)} nats/token from the base model over all rounds (limit ${limits.anchorDriftTotal})`);
  }
  const op = report.old_pairs;
  if (op.n && op.win_current != null && op.win_candidate < op.win_current - limits.oldWinDrop) {
    reasons.push(`it forgot earlier corrections: ${Math.round(op.win_candidate * 100)}% right, was ${Math.round(op.win_current * 100)}%`);
  }
  const oe = report.old_examples;
  if (oe.n && oe.current != null && oe.candidate < oe.current - limits.oldLpDrop) {
    reasons.push(`it forgot earlier sessions: ${(oe.current - oe.candidate).toFixed(3)} nats/token worse`);
  }
  if (!compactOnly) {
    const np = report.new_pairs;
    const ne = report.new_examples;
    const learned = (np.n && np.margin_candidate > np.margin_current) || (ne.n && ne.candidate > ne.current);
    if ((np.n || ne.n) && !learned) {
      reasons.push("it did not learn this round's lessons (no better on them than the current model)");
    }
  }
  return { ok: reasons.length === 0, reasons, report };
}

/** General coding questions; the base model's own answers to them measure drift (cached per base). */
export const ANCHOR_PROMPTS = [
  "Write a Python function that returns the n-th Fibonacci number iteratively.",
  "Explain the difference between a process and a thread in two sentences.",
  "Write a JavaScript function that debounces another function.",
  "What does `git rebase` do, compared with `git merge`?",
  "Write a SQL query returning the five customers with the highest total order amount.",
  "Write a C function that reverses a null-terminated string in place.",
  "Explain big-O notation for binary search and why.",
  "Write a Bash one-liner that counts lines in all .py files under the current directory.",
  "Write a Rust function that returns the largest element of a slice of i32, or None if empty.",
  "What is a race condition? Give a short example.",
  "Write a Python class implementing a stack with push, pop and peek.",
  "Write a regular expression that matches an ISO 8601 date like 2024-03-09, and explain it.",
  "Explain what a closure is in JavaScript with a small example.",
  "Write a Go function that reads a file and returns its number of lines.",
  "What is the difference between TCP and UDP?",
  "Write a unit test with pytest for a function add(a, b).",
  "Write a TypeScript type for a JSON object with an id (number), a name (string) and optional tags (string array).",
  "Explain what a hash table is and its average lookup cost.",
  "Write a Python function that merges two sorted lists into one sorted list.",
  "Write a Makefile rule that compiles main.c into an executable named app.",
  "Explain why floating-point 0.1 + 0.2 is not exactly 0.3.",
  "Write a Java method that checks whether a string is a palindrome.",
  "What does the HTTP status code 409 mean, and when should an API return it?",
  "Write a Dockerfile for a small Node.js app that runs `node server.js`.",
];

// ---------------------------------------------------------------- the command

/** The training run in progress, if any: { pid, host, started, eta_end, where } (null: none). */
export function trainingLock(stateDir) {
  const f = path.join(stateDir, "training", "running.json");
  const l = readJson(f);
  if (!l) {
    return null;
  }
  try {
    if (l.host === os.hostname()) {
      process.kill(l.pid, 0);
    }
    return l;
  } catch (err) {
    if (err.code === "EPERM") {
      return l;
    }
    fs.rmSync(f, { force: true });
    return null;
  }
}

function progressLine(out) {
  const tty = Boolean(out.isTTY);
  let last = 0;
  return {
    show(text, force = false) {
      if (tty) {
        out.write(`\r\x1b[2K  ${text.slice(0, (out.columns ?? 100) - 3)}`);
      } else if (force || Date.now() - last > 30_000) {
        last = Date.now();
        out.write(`  ${text}\n`);
      }
    },
    done() {
      if (tty) {
        out.write("\r\x1b[2K");
      }
    },
  };
}

const bar = (f, w = 16) => `▕${"█".repeat(Math.round(f * w))}${"░".repeat(w - Math.round(f * w))}▏`;

/**
 * `ccode train`: learn the approved sessions' lessons into the next round.
 * o: { until, hours, on, rank, epochs, maxLen, dryRun, compactOnly }.
 */
export async function trainCommand(o, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const stateDir = stateDirReal(env);
  const say = (t) => stdout.write(`${t}\n`);
  const rank = o.rank ? Number(o.rank) : DEFAULTS.rank;
  const epochs = o.epochs ? Number(o.epochs) : DEFAULTS.epochs;
  const maxLen = o.maxLen ? Number(o.maxLen) : DEFAULTS.maxLen;
  if (![rank, epochs, maxLen].every((n) => Number.isInteger(n) && n > 0) || rank % 8 !== 0) {
    stderr.write("crowdcode: --rank must be a multiple of 8, --epochs and --max-len positive integers\n");
    return 2;
  }
  let deadline;
  try {
    deadline = deadlineOf(o);
  } catch (err) {
    stderr.write(`crowdcode: ${err.message}\n`);
    return 2;
  }
  const servers = loadServers(env);
  const server = o.on ? servers.find((s) => s.name === o.on) : servers.find((s) => s.role === "coder" && s.kind !== "url");
  if (!server) {
    stderr.write(o.on ? `crowdcode: no server named ${o.on} in the configuration (ccode servers lists them)\n` : "crowdcode: training needs a coding model CrowdCode™ runs (this computer or SSH); run `ccode setup`\n");
    return 1;
  }
  if (server.engine && server.engine !== "vllm") {
    stderr.write(`crowdcode: ${server.name} runs on ${server.engine}; fine-tuning needs vLLM serving the model's original (BF16) weights. Choose one with: ccode models use NAME --engine vllm\n`);
    return 1;
  }
  if (server.kind === "url" || server.role !== "coder") {
    stderr.write(`crowdcode: ${server.name} is ${server.kind === "url" ? "a server CrowdCode™ only uses (url)" : "the media model"}; training needs a coding model CrowdCode™ runs\n`);
    return 1;
  }
  const lock = trainingLock(stateDir);
  if (lock) {
    stderr.write(`crowdcode: training is already running (started ${clock(Date.parse(lock.started))} on ${lock.where}, done about ${clock(lock.eta_end)})\n`);
    return 1;
  }
  const users = servers.reduce((n, s) => n + otherUsers(stateDir, s.name, null), 0);
  if (users && !o.dryRun) {
    stderr.write(`crowdcode: ${users} CrowdCode™ session(s) are using the models; close them first (training pauses the models)\n`);
    return 1;
  }

  // The lessons, and what this round learns.
  const prev = newestRound(stateDir, server.model);
  const learned = new Set(prev?.manifest?.lessons_all ?? []);
  const lessons = allLessons(stateDir);
  let categories = null;
  if (o.category) {
    categories = new Set();
    for (const name of String(o.category).split(",").map((c) => c.trim()).filter(Boolean)) {
      const ids = name === "unlabeled" ? ["unlabeled"] : resolveTopics(name);
      if (!ids) {
        stderr.write(`crowdcode: no field or topic "${name}"; the fields are: ${TAXONOMY.map((d) => d.id).join(", ")} (topics: ccode training topics)\n`);
        return 2;
      }
      ids.forEach((x) => categories.add(x));
    }
  }
  const { fresh, replay } = planData(lessons, learned, prev?.name ?? "", categories);
  const compactNeeded = prev && (prev.config?.r ?? 0) + rank > DEFAULTS.maxRank;
  if (!o.compactOnly && !fresh.length) {
    const cand = listCandidates(stateDir);
    const waiting = cand.filter((c) => c.status === "candidate").length;
    say(`nothing new to learn: ${lessons.length} lesson(s), all in ${prev?.name ?? "no round yet"}.${waiting ? ` ${waiting} session(s) wait for your approval: ccode training, then ccode training approve RUN_ID (or approve all)` : ""}`);
    return 0;
  }
  if (o.compactOnly && !prev) {
    say("no round to compact yet");
    return 0;
  }

  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const runner = server.kind === "ssh" ? remoteRunner(server, id) : localRunner(server, stateDir, id);
  const localWork = ensurePrivateDir(path.join(ensurePrivateDir(path.join(stateDir, "training", "work")), `${id}-local`));
  const lockFile = path.join(stateDir, "training", "running.json");
  const abort = new AbortController();
  const onSig = () => {
    if (!abort.signal.aborted) {
      stdout.write("\n  stopping: nothing changes until a round passes the gate\n");
      abort.abort(new Error("stopped"));
    }
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  let gateHandle = null;
  let gateSession = null;
  const report = { id, started: new Date().toISOString(), where: runner.where, server: server.name, base: server.model, fresh: fresh.length, replay: replay.length, prev: prev?.name ?? null };
  const progress = progressLine(stdout);
  try {
    await runner.init();
    const speedKey = sha(`${server.model}|${runner.where}`).slice(0, 12);
    const speedFile = `${runner.cache}/speed-${speedKey}.json`;
    const gateSpeedFile = path.join(stateDir, "training", `gate-speed-${speedKey}.json`);
    const anchorsFile = path.join(stateDir, "training", `anchors-${sha(`${server.model}|${cachedBaseDigest(stateDir, server.model) ?? ""}`).slice(0, 12)}.json`);
    const sizeGb = await runner.sizeGb(server.model);
    if (!(sizeGb > 0)) {
      throw new Error(`${server.model}${runner.remote ? ` on ${runner.where}` : ""} has no safetensors weights`);
    }

    // The data, tokenized (CPU) for exact sizes and the estimate.
    const trainLessons = [...fresh, ...replay.map((l) => ({ ...l, replay: true }))];
    const trainFile = path.join(localWork, "train.jsonl");
    fs.writeFileSync(trainFile, trainLessons.map((l) => JSON.stringify({ id: l.id, replay: Boolean(l.replay), ...l.example })).join("\n") + "\n", { mode: 0o600 });
    const remoteTrain = `${runner.work}/train.jsonl`;
    await runner.put(trainFile, remoteTrain);
    let seqTokens = [];
    if (!o.compactOnly) {
      progress.show("measuring the lessons …", true);
      const t = await runner.run(["tokenize", "--base", server.model, "--data", remoteTrain, "--out", `${runner.work}/train-items.jsonl`, "--max-len", String(maxLen)], () => {}, abort.signal);
      if (t.code !== 0) {
        throw new Error(`reading the lessons failed:\n${t.tail}`);
      }
      const itemsText = await runner.read(`${runner.work}/train-items.jsonl`);
      seqTokens = (itemsText ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l).ids.length);
      progress.done();
    }
    const speed = JSON.parse((await runner.read(speedFile)) ?? "null");
    const gs = readJson(gateSpeedFile);
    const gateLessons = sample(lessons, GATE.maxLessons, id);
    const gateTokensGuess = seqTokens.length ? (seqTokens.reduce((a, b) => a + b, 0) / seqTokens.length) * (gateLessons.length * 1.4 + ANCHOR_PROMPTS.length * 0.3) : 0;
    const est = estimateTrain(seqTokens, speed, { epochs, sizeGb });
    const gEst = estimateGate(gateTokensGuess, gs, { anchorsCached: fs.existsSync(anchorsFile) });
    const gateTotal = gEst.start + gEst.anchors + gEst.tokenize + gEst.score;
    const trainTotal = est ? est.load + est.train + est.save : null;
    const pairs = fresh.filter((l) => l.kind === "pair").length;
    say(`CrowdCode™ fine-tuning on ${runner.where} (${path.basename(server.model)}${prev ? `, on top of ${prev.name}` : ", first round"})`);
    if (!o.compactOnly) {
      say(`  lessons: ${fresh.length} new (${pairs} correction(s), ${fresh.length - pairs} kept session(s)) + ${replay.length} earlier one(s) replayed so they are not forgotten`);
      say(`  by field: ${byCategory(fresh)}${replay.length ? `; replayed: ${byCategory(replay)}` : ""}`);
      say(`  ${seqTokens.reduce((a, b) => a + b, 0).toLocaleString("en-US")} tokens × ${epochs} epoch(s), LoRA rank ${rank}${compactNeeded ? `; the adapter is full (rank ${prev.config.r}), so it is compacted first` : ""}`);
    } else {
      say(`  compacting ${prev.name} (rank ${prev.config?.r}) to at most rank ${DEFAULTS.compactTo}`);
    }
    if (trainTotal != null || o.compactOnly) {
      const total = (trainTotal ?? 60) + gateTotal;
      say(`  estimated ${duration(total)}: ${o.compactOnly ? "compacting about 1 min" : `training ${duration(trainTotal)}`}, checking with vLLM ${duration(gateTotal)} → done about ${clock(Date.now() + total * 1000)}`);
    } else {
      say(`  first run on this GPU: the time estimate comes after the first minute of training (checking with vLLM afterwards: about ${duration(gateTotal)})`);
    }
    if (deadline) {
      say(`  time limit ${clock(deadline)}: training stops in time to check and save the round`);
    }
    if (o.dryRun) {
      return 0;
    }

    // Pause the models on that machine (only CrowdCode™'s own, never anyone else's), then check the GPU.
    writeFileAtomic(lockFile, JSON.stringify({ pid: process.pid, host: os.hostname(), started: new Date().toISOString(), eta_end: Date.now() + ((trainTotal ?? 3600) + gateTotal) * 1000, where: runner.where }));
    const sameMachine = servers.filter((s) => (server.kind === "ssh" ? s.kind === "ssh" && s.ssh === server.ssh : s.kind === "local"));
    const paused = await stopIdleServers({ servers: sameMachine, stateDir });
    if (paused.length) {
      say(`  paused ${paused.join(", ")} (they start again with your next CrowdCode™ session)`);
    }
    const longest = Math.max(1024, ...seqTokens);
    const gpu = await gpuOf(runner);
    if (gpu && !o.compactOnly) {
      const need = neededGb(sizeGb, longest);
      // A moment for freed memory to show.
      let free = gpu.freeGb;
      for (let i = 0; i < 10 && free < need; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        free = (await gpuOf(runner))?.freeGb ?? free;
      }
      if (free < need) {
        throw new Error(`the GPU (${gpu.name}) has ${free.toFixed(1)} GB free and training needs about ${need.toFixed(0)} GB. Something else is using it; CrowdCode™ never stops other programs. Try again when it is free, lower --max-len, or train on another computer with --on`);
      }
    }

    // Compaction first, if the adapter is full (or asked for).
    let prevDir = null;
    const roundName = nextRoundName(stateDir);
    const candDir = `${runner.work}/${roundName}`;
    if (prev) {
      prevDir = `${runner.adapters}/${prev.name}`;
      if (runner.remote) {
        const has = await runner.exec(`test -f ${shq(`${prevDir}/adapter_model.safetensors`)} && echo yes`);
        if (!has.stdout.includes("yes")) {
          await runner.exec(`mkdir -p ${shq(prevDir)}`);
          for (const f of ["adapter_config.json", "adapter_model.safetensors"]) {
            await runner.put(path.join(prev.dir, f), `${prevDir}/${f}`);
          }
        }
      }
    }
    if (compactNeeded || o.compactOnly) {
      progress.show("compacting the adapter …", true);
      const out = o.compactOnly ? candDir : `${runner.work}/compacted`;
      let info = null;
      const c = await runner.run(["compact", "--adapter", prevDir, "--out", out, "--max-rank", String(o.compactOnly ? DEFAULTS.compactTo : DEFAULTS.maxRank - rank)], (e) => e.event === "done" && (info = e), abort.signal);
      progress.done();
      if (c.code !== 0) {
        throw new Error(`compacting failed:\n${c.tail}`);
      }
      say(`  compacted rank ${info.before.rank} → ${info.rank}, keeping ${(info.energy_kept_min * 100).toFixed(2)}% of every layer's change (at least)`);
      report.compacted = info;
      prevDir = out;
    }

    // Training.
    let done = null;
    if (!o.compactOnly) {
      const t0 = Date.now();
      const gateLeft = gateTotal;
      const show = (e) => {
        if (e.event === "phase") {
          progress.show(e.phase === "load" ? `loading ${path.basename(server.model)} onto the GPU (${e.size_gb} GB) …` : e.phase === "save" ? "saving the round …" : "training …", true);
        } else if (e.event === "progress") {
          const left = e.eta_s + gateLeft;
          progress.show(`training ${bar(e.tokens / e.tokens_total)} ${Math.round((100 * e.tokens) / e.tokens_total)}% · ${e.item}/${e.items} · ${e.tok_s.toLocaleString("en-US")} tok/s · loss ${e.loss} · ${duration(left)} left, done about ${clock(Date.now() + left * 1000)}`);
        } else if (e.event === "done") {
          done = e;
        }
      };
      const args = ["train", "--base", server.model, "--data", remoteTrain, "--out", candDir, "--rank", String(rank), "--epochs", String(epochs), "--max-len", String(maxLen), "--speed", speedFile, "--seed", String(listRounds(stateDir).length)];
      if (prevDir) {
        args.push("--prev", prevDir);
      }
      if (deadline) {
        args.push("--deadline", String(Math.floor((deadline - gateTotal * 1000 - 120_000) / 1000)));
      }
      const r = await runner.run(args, show, abort.signal);
      progress.done();
      if (abort.signal.aborted) {
        throw new Error("stopped");
      }
      if (r.code !== 0 || !done || done.status === "failed") {
        throw new Error(`training failed${done?.reason ? `: ${done.reason}` : ""}:\n${r.tail}`);
      }
      report.train = { ...done, wall_s: Math.round((Date.now() - t0) / 1000) };
      say(`  trained ${done.items_trained}/${done.items_planned} item(s) in ${duration(done.seconds)}${done.stopped ? ` (stopped at the time limit)` : ""}; loss ${done.loss_first} → ${done.loss_last}; adapter rank ${done.rank} (${done.meter.effective_rank_max} of it in use)`);
    }

    // The gate: vLLM serves base, current round and candidate; scores the lessons and the general-coding anchors.
    const g0 = Date.now();
    progress.show("starting vLLM to check the round …", true);
    gateSession = claimSession(path.join(ensurePrivateDir(path.join(stateDir, "sessions")), `train-${id}`));
    gateHandle = startServers({ servers: [server], stateDir, sessionDir: gateSession });
    await gateHandle.ready("coder");
    const startS = (Date.now() - g0) / 1000;
    const baseName = path.basename(server.model);
    const api = server.baseUrl;
    const root = api.replace(/\/v1$/, "");
    const models = (await (await fetch(`${api}/models`)).json()).data.map((m) => m.id);
    let anchors = readJson(anchorsFile);
    const a0 = Date.now();
    if (!anchors) {
      progress.show("the base model answers the general-coding questions (once per base) …", true);
      // All at once: vLLM batches them.
      anchors = await Promise.all(
        ANCHOR_PROMPTS.map(async (p) => {
          const messages = [{ role: "system", content: "You are a helpful coding assistant." }, { role: "user", content: p }];
          const r = await chat({ baseUrl: api, model: baseName, messages, temperature: 0, signal: abort.signal });
          return { messages: [...messages, { role: "assistant", content: r.content.slice(0, 2500) }] };
        }),
      );
      writeFileAtomic(anchorsFile, JSON.stringify(anchors), 0o600);
    }
    const anchorsS = (Date.now() - a0) / 1000;
    const gateFile = path.join(localWork, "gate.jsonl");
    const freshIds = new Set(fresh.map((l) => l.id));
    fs.writeFileSync(
      gateFile,
      [...new Map([...fresh, ...gateLessons].map((l) => [l.id, l])).values()].map((l) => JSON.stringify({ id: l.id, ...l.example })).concat(anchors.map((x, i) => JSON.stringify({ id: `anchor-${i}`, kind: "anchor", messages: x.messages }))).join("\n") + "\n",
      { mode: 0o600 },
    );
    const remoteGate = `${runner.work}/gate.jsonl`;
    await runner.put(gateFile, remoteGate);
    const k0 = Date.now();
    const tk = await runner.run(["tokenize", "--base", server.model, "--data", remoteGate, "--out", `${runner.work}/gate-items.jsonl`, "--max-len", "30000"], () => {}, abort.signal);
    if (tk.code !== 0) {
      throw new Error(`preparing the check failed:\n${tk.tail}`);
    }
    const items = ((await runner.read(`${runner.work}/gate-items.jsonl`)) ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const tokS = (Date.now() - k0) / 1000;
    const load = await fetch(`${root}/v1/load_lora_adapter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lora_name: roundName, lora_path: candDir }) });
    if (!load.ok) {
      throw new Error(`vLLM did not load the new round: ${(await load.text()).slice(0, 300)}${load.status === 404 ? " (start vLLM with scripts/vllm-serve.sh: it allows loading adapters at runtime)" : ""}`);
    }
    const current = prev && models.includes(prev.name) ? prev.name : baseName;
    const totalTok = items.reduce((s, x) => s + x.ids.length, 0) * (current === baseName ? 2 : 3);
    let scored = 0;
    const s0 = Date.now();
    const tick = (n) => {
      scored += n;
      const rate = scored / Math.max(0.5, (Date.now() - s0) / 1000);
      const left = (totalTok - scored) / rate;
      progress.show(`checking with vLLM ${bar(scored / totalTok)} ${Math.round((100 * scored) / totalTok)}% · ${Math.round(rate).toLocaleString("en-US")} tok/s · ${duration(left)} left, done about ${clock(Date.now() + left * 1000)}`);
    };
    const scoreOpts = { signal: abort.signal, onTokens: tick };
    const sBase = await scoreItems(api, baseName, items, scoreOpts);
    const sCur = current === baseName ? sBase : await scoreItems(api, current, items, scoreOpts);
    const sCand = await scoreItems(api, roundName, items, scoreOpts);
    progress.done();
    const scoreS = (Date.now() - s0) / 1000;
    writeFileAtomic(gateSpeedFile, JSON.stringify({ start_s: startS, anchors_s: anchorsS || gs?.anchors_s, tokenize_s: tokS, prefill_tok_s: scored / Math.max(0.5, scoreS) }), 0o600);
    const verdict = gateDecision({ items, base: sBase, current: sCur, cand: sCand, fresh: freshIds, compactOnly: Boolean(o.compactOnly) });
    report.gate = { ...verdict, current, seconds: Math.round((Date.now() - g0) / 1000) };
    const r = verdict.report;
    const pct = (x) => (x == null ? "–" : `${Math.round(x * 100)}%`);
    const num = (x) => (x == null ? "–" : x.toFixed(3));
    say(`  checked by vLLM (${items.length} sequences, against ${current === baseName ? "the base model" : current}):`);
    if (r.new_pairs.n || r.new_examples.n) {
      say(`    new lessons: corrections right ${pct(r.new_pairs.win_current)} → ${pct(r.new_pairs.win_candidate)}; kept sessions ${num(r.new_examples.current)} → ${num(r.new_examples.candidate)} (log-prob/token, higher is better)`);
    }
    if (r.old_pairs.n || r.old_examples.n) {
      say(`    earlier lessons: corrections right ${pct(r.old_pairs.win_current)} → ${pct(r.old_pairs.win_candidate)}; sessions ${num(r.old_examples.current)} → ${num(r.old_examples.candidate)}`);
    }
    say(`    general coding (the base model's own answers): ${num(r.anchors.current)} → ${num(r.anchors.candidate)}; base ${num(r.anchors.base)}`);

    // Optionally, real work too: the coding tasks of `ccode bench`, with the candidate and the current model.
    if (verdict.ok && o.bench !== false && !o.compactOnly) {
      const { runBench } = await import("./bench.mjs");
      const { detectServer } = await import("./model-client.mjs");
      const bench = {};
      for (const [label, model] of [["current", current], ["candidate", roundName]]) {
        progress.show(`coding tasks with the ${label} model …`, true);
        const srv = await detectServer({ baseUrl: api, model });
        const b = await runBench({ server: srv, stateDir });
        bench[label] = { passed: b.passed, of: b.results.length };
      }
      progress.done();
      report.bench = bench;
      say(`    coding tasks (ccode bench): ${bench.current.passed}/${bench.current.of} → ${bench.candidate.passed}/${bench.candidate.of}`);
      // Within the benchmark's run-to-run noise is not a regression: measured about ±2 of 24 runs
      // (8%) on the v1 tasks, so the tolerance is 8% of the runs, at least 2 tasks.
      const tolerance = Math.max(2, Math.ceil(0.08 * bench.current.of));
      if (bench.candidate.passed <= bench.current.passed - tolerance) {
        verdict.ok = false;
        verdict.reasons.push(`it solves fewer coding tasks (${bench.candidate.passed} of ${bench.candidate.of}, was ${bench.current.passed})`);
      }
    }
    if (!verdict.ok) {
      await fetch(`${root}/v1/unload_lora_adapter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lora_name: roundName }) }).catch(() => {});
      say(`  NOT kept: ${verdict.reasons.join("; ")}. The model stays as it was${prev ? ` (${prev.name})` : ""}.`);
      report.result = "rejected";
      return 1;
    }
    // Kept: the next round, where vLLM loads it on every start, with its manifest.
    const meter = report.train?.meter ?? null;
    const manifest = {
      schema: "crowdcode-round-v1",
      round: roundName,
      base: server.model,
      base_sha256: cachedBaseDigest(stateDir, server.model),
      parent: prev?.name ?? null,
      created: new Date().toISOString(),
      lessons_new: [...freshIds],
      lessons_all: [...new Set([...learned, ...freshIds])],
      // What it learned, by topic and field of the fixed taxonomy: how adapters are grouped per model and topic.
      labels: adapterLabels([...new Set([...learned, ...freshIds])].map((lid) => lessons.find((l) => l.id === lid)?.category ?? "other.other")),
      replayed: replay.length,
      rank: report.train?.rank ?? report.compacted?.rank,
      meter,
      compacted: report.compacted ?? null,
      gate: verdict.report,
      trained_on: runner.where,
    };
    const manifestFile = path.join(localWork, MANIFEST);
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await runner.put(manifestFile, `${candDir}/${MANIFEST}`);
    const mv = await runner.exec(`mv ${shq(candDir)} ${shq(`${runner.adapters}/${roundName}`)}`);
    if (!mv.ok) {
      throw new Error(`keeping the round: ${mv.stderr.trim()}`);
    }
    if (runner.remote) {
      // A copy here too: patches, receipts and the next round's lineage read it.
      const local = ensurePrivateDir(path.join(adaptersDir(stateDir), roundName));
      for (const f of ["adapter_config.json", "adapter_model.safetensors", MANIFEST]) {
        await runner.get(`${runner.adapters}/${roundName}/${f}`, path.join(local, f));
      }
    }
    report.result = "kept";
    report.round = roundName;
    say(`  kept as ${roundName} (sha256 ${(await adapterDigest(path.join(adaptersDir(stateDir), roundName)))?.slice(0, 16) ?? "?"}…). Your next CrowdCode™ session uses it.`);
    if (meter) {
      const used = meter.effective_rank_max / DEFAULTS.maxRank;
      say(`  adapter room in use: ${bar(Math.min(1, used))} ${Math.round(used * 100)}% (rank ${meter.effective_rank_max} of ${DEFAULTS.maxRank}; compacted automatically when full)`);
    }
    return 0;
  } catch (err) {
    progress.done();
    report.result = abort.signal.aborted ? "stopped" : "failed";
    report.error = err.message;
    stderr.write(abort.signal.aborted ? "  stopped. Nothing changed: the model is as it was.\n" : `crowdcode: ${err.message}\n  Nothing changed: the model is as it was.\n`);
    return abort.signal.aborted ? 130 : 1;
  } finally {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    if (gateHandle) {
      const stopped = await gateHandle.stop().catch(() => []);
      if (stopped.length && !o.keepServers) {
        stdout.write(`  stopped ${stopped.join(", ")}\n`);
      }
    }
    if (gateSession) {
      removeSession(gateSession);
    }
    report.finished = new Date().toISOString();
    if (!o.dryRun) {
      const reports = ensurePrivateDir(path.join(stateDir, "training", "reports"));
      writeFileAtomic(path.join(reports, `${id}.json`), JSON.stringify(report, null, 2), 0o600);
    }
    fs.rmSync(lockFile, { force: true });
    fs.rmSync(localWork, { recursive: true, force: true });
    await runner.cleanup?.().catch(() => {});
  }
}

/** The last training run's report, or null. */
export function lastReport(stateDir) {
  const dir = path.join(stateDir, "training", "reports");
  try {
    const f = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort().at(-1);
    return f ? readJson(path.join(dir, f)) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the adapter's room

/** `ccode adapters meter`: how much of the newest round's room its learning uses. */
export async function meterCommand({ env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const stateDir = stateDirReal(env);
  const server = loadServers(env).find((s) => s.role === "coder" && s.kind === "local");
  const r = listRounds(stateDir).at(-1);
  if (!r) {
    stdout.write("no fine-tuning round yet\n");
    return 0;
  }
  const py = pythonOf(server?.vllm);
  return new Promise((resolve) => {
    const c = spawn(py, [TRAIN_SCRIPT, "meter", "--adapter", r.dir, "--max-rank", String(DEFAULTS.maxRank)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (b) => (out += b));
    c.stderr.on("data", (b) => (err += b));
    c.on("error", (e) => {
      stderr.write(`crowdcode: ${e.message} (the meter needs vLLM's Python: ${py})\n`);
      resolve(1);
    });
    c.on("close", (code) => {
      const m = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).find((e) => e.event === "meter");
      if (code !== 0 || !m) {
        stderr.write(`crowdcode: ${filteredTail(err.split("\n")) || "meter failed"}\n`);
        resolve(1);
        return;
      }
      const used = m.effective_rank_max / DEFAULTS.maxRank;
      stdout.write(`${r.name}: rank ${m.rank} allocated, ${m.effective_rank_max} in use (99% of its change; median layer ${m.effective_rank_median}), ${m.modules} layers\n`);
      stdout.write(`room in use: ${bar(Math.min(1, used))} ${Math.round(used * 100)}% of ${DEFAULTS.maxRank}. ${m.rank + DEFAULTS.rank > DEFAULTS.maxRank ? "The next `ccode train` compacts it first." : "Fine."}\n`);
      resolve(0);
    });
  });
}

// ---------------------------------------------------------------- patches

/**
 * `ccode patch export FILE [--round NAME] [--no-lessons]`: a round in one file — its
 * adapter (the weights' change), its manifest, and the lessons it learned (to learn
 * them again on another base).
 */
export async function exportPatch(file, { env = process.env, round = null, lessons = true, onInfo = null } = {}) {
  const stateDir = stateDirReal(env);
  const r = round ? listRounds(stateDir).find((x) => x.name === round) : listRounds(stateDir).at(-1);
  if (!r) {
    throw new Error(round ? `no round ${round}` : "no fine-tuning round yet");
  }
  // The base weights' digest identifies the model the adapter plugs into: computed once if missing (minutes).
  const baseDir = r.manifest?.base ?? r.config?.base_model_name_or_path ?? null;
  let baseSha = r.manifest?.base_sha256 ?? (baseDir ? cachedBaseDigest(stateDir, baseDir) : null);
  if (!baseSha && baseDir && fs.existsSync(baseDir)) {
    onInfo?.(`hashing the base weights once (${path.basename(baseDir)}) …`);
    baseSha = await computeBaseDigest(stateDir, baseDir);
  }
  const files = [];
  const learnedIds = new Set(r.manifest?.lessons_all ?? []);
  const kept = lessons ? allLessons(stateDir).filter((l) => learnedIds.has(l.id)) : [];
  const manifest = {
    schema: PATCH_SCHEMA,
    round: r.name,
    created: new Date().toISOString(),
    base: { name: path.basename(baseDir ?? ""), sha256: baseSha },
    // Per base model and per topic: what a catalog groups adapters by, readable without the weights.
    labels: r.manifest?.labels ?? adapterLabels(allLessons(stateDir).filter((l) => learnedIds.has(l.id)).map((l) => l.category)),
    rank: r.config?.r ?? null,
    adapter_sha256: await adapterDigest(r.dir),
    lessons: kept.length,
    round_manifest: r.manifest,
  };
  files.push({ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2)) });
  for (const f of ["adapter_config.json", "adapter_model.safetensors"]) {
    files.push({ name: `adapter/${f}`, data: fs.readFileSync(path.join(r.dir, f)) });
  }
  if (kept.length) {
    files.push({ name: "lessons.jsonl", data: Buffer.from(`${kept.map((l) => JSON.stringify(l)).join("\n")}\n`) });
  }
  writeFileAtomic(path.resolve(file), writeZip(files), 0o600);
  return { round: r.name, lessons: kept.length, bytes: fs.statSync(path.resolve(file)).size };
}

/**
 * `ccode patch apply FILE`: on the same base (its weights digest matches), the adapter
 * becomes the next round; on another base, its lessons are kept to be learned by the
 * next `ccode train`.
 */
export async function applyPatch(file, { env = process.env } = {}) {
  const stateDir = stateDirReal(env);
  const zip = readZip(fs.readFileSync(file));
  const get = (n) => zip.get(n)?.();
  const manifest = JSON.parse(get("manifest.json")?.toString("utf8") ?? "null");
  if (manifest?.schema !== PATCH_SCHEMA) {
    throw new Error(`${file} is not a CrowdCode™ patch`);
  }
  const server = loadServers(env).find((s) => s.role === "coder" && s.kind !== "url");
  const base = server?.model ?? null;
  const baseSha = base ? cachedBaseDigest(stateDir, base) : null;
  const lessonsText = get("lessons.jsonl")?.toString("utf8") ?? "";
  const sameBase = manifest.base?.sha256 && baseSha && manifest.base.sha256 === baseSha;
  if (sameBase) {
    const name = nextRoundName(stateDir);
    const dir = ensurePrivateDir(path.join(adaptersDir(stateDir), name));
    const cfg = JSON.parse(get("adapter/adapter_config.json").toString("utf8"));
    cfg.base_model_name_or_path = base;
    fs.writeFileSync(path.join(dir, "adapter_config.json"), JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, "adapter_model.safetensors"), get("adapter/adapter_model.safetensors"), { mode: 0o600 });
    const ids = lessonsText.split("\n").filter(Boolean).map((l) => JSON.parse(l).id);
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({ ...(manifest.round_manifest ?? {}), round: name, base, base_sha256: baseSha, imported_from: { file: path.basename(file), round: manifest.round }, lessons_all: ids }, null, 2), { mode: 0o600 });
    if (lessonsText) {
      fs.writeFileSync(path.join(importedDir(stateDir), `${name}.jsonl`), lessonsText, { mode: 0o600 });
    }
    return { applied: "adapter", round: name, dir };
  }
  if (!lessonsText) {
    throw new Error(`this patch was made for ${manifest.base?.name ?? "another base"} and holds no lessons to learn again here`);
  }
  const out = path.join(importedDir(stateDir), `${path.basename(file).replace(/[^\w.-]/g, "_")}.jsonl`);
  fs.writeFileSync(out, lessonsText, { mode: 0o600 });
  return { applied: "lessons", lessons: lessonsText.split("\n").filter(Boolean).length, from: manifest.base?.name ?? null };
}
