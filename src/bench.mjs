// `ccode bench`: does the model (or a fine-tuning round) actually solve coding
// tasks? Each task of bench-tasks.mjs runs as a real CrowdCode™ task, headless,
// in a fresh scratch project with its own Enclawed engine (every call decided,
// shell commands contained, nothing asked: what would ask is denied, as with
// -p). When the model is done, hidden checks are added and run through
// Enclawed like --verify-cmd; the task passes when they exit 0. Results are
// kept per model, so models and rounds can be compared (`ccode bench history`).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { runTask, runVerify } from "./agent.mjs";
import * as BT from "./bench-tasks.mjs";
import { WORK_KINDS } from "./taxonomy.mjs";
import { openEngine } from "./engine.mjs";
import { writeFileAtomic } from "./lifecycle.mjs";
import { ensurePrivateDir, stateDirReal } from "./state.mjs";

/**
 * The task sets: v1, twelve small single-file tasks; v2, realistic multi-file
 * projects of every kind of work (taxonomy.mjs WORK_KINDS). Results compare
 * within a version only.
 */
export const SUITES = Object.freeze({
  v1: { version: BT.BENCH_VERSION, tasks: BT.TASKS },
  v2: { version: "crowdcode-bench-v2", tasks: BT.TASKS_V2 ?? [] },
});
/** The suite `ccode bench` runs by default: v2 once it has tasks. */
export const DEFAULT_SUITE = SUITES.v2.tasks.length ? "v2" : "v1";
const BENCH_VERSION = BT.BENCH_VERSION;
const TASKS = BT.TASKS;

/**
 * How coding work is usually split by kind, as a first estimate from public
 * descriptions of coding-agent use (fixing and adding dominate). Replaced by
 * the person's own split once enough of their sessions are labeled (weightsOf).
 */
export const WORK_WEIGHTS = Object.freeze({ bugfix: 0.25, feature: 0.25, refactor: 0.1, tests: 0.1, debug: 0.1, config: 0.07, script: 0.05, explain: 0.08 });

/**
 * The weights for the weighted score: the kinds of the person's labeled sessions
 * (at least `min`, each kind counted once more so none is zero), else WORK_WEIGHTS.
 * { weights, source: "your sessions" | "default", sessions }.
 */
export async function weightsOf(stateDir, { min = 10 } = {}) {
  try {
    const { listCandidates } = await import("./training.mjs");
    const kinds = listCandidates(stateDir)
      .filter((c) => c.status !== "dropped" && c.label?.kind && Object.hasOwn(WORK_KINDS, c.label.kind))
      .map((c) => c.label.kind);
    if (kinds.length >= min) {
      const n = Object.fromEntries(Object.keys(WORK_KINDS).map((k) => [k, 1]));
      for (const k of kinds) {
        n[k]++;
      }
      const total = Object.values(n).reduce((a, b) => a + b, 0);
      return { weights: Object.fromEntries(Object.entries(n).map(([k, v]) => [k, v / total])), source: "your sessions", sessions: kinds.length };
    }
  } catch {
    // no sessions: the default
  }
  return { weights: { ...WORK_WEIGHTS }, source: "default", sessions: 0 };
}

/** Per kind { passed, runs }, and the score weighted over the kinds that ran (0..1), or null for tasks without kinds. */
export function scoreByKind(results, tasks, weights) {
  const kindOf = new Map(tasks.map((t) => [t.id, t.kind]));
  const by = {};
  for (const r of results) {
    const k = kindOf.get(r.id);
    if (k) {
      by[k] ??= { passed: 0, runs: 0 };
      by[k].runs++;
      by[k].passed += r.pass ? 1 : 0;
    }
  }
  const kinds = Object.keys(by);
  const wsum = kinds.reduce((s, k) => s + (weights[k] ?? 0), 0);
  const weighted = kinds.length && wsum > 0 ? kinds.reduce((s, k) => s + (weights[k] ?? 0) * (by[k].passed / by[k].runs), 0) / wsum : null;
  return { by, weighted };
}

function gitInit(dir) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=CrowdCode bench", "-c", "user.email=bench@crowdcode.invalid", "-c", "init.defaultBranch=main", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "the task as given");
}

/** A UI that shows nothing (the benchmark reports per task instead). */
// A UI that shows nothing, at every depth: each method, and what each returns (a helper's own UI
// from forAgent, a stop function), is again a silent UI; never a thenable, so awaiting one is fine.
export const quietUi = () =>
  new Proxy(function quiet() {}, {
    get: (_, k) => (k === "then" || typeof k === "symbol" ? undefined : quietUi()),
    apply: () => quietUi(),
  });

function writeFiles(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
}

/** Run one task; { id, pass, seconds, calls, refused, asked, outcome, stop, tokens, error }. */
export async function runOne(t, { server, benchDir, maxSeconds = 300, maxIterations = 20, fetchImpl = fetch, webSearch = null }) {
  const dir = fs.mkdtempSync(path.join(ensurePrivateDir(path.join(benchDir, "work")), `${t.id}-`));
  const t0 = Date.now();
  const out = { id: t.id, pass: false, status: "fail", seconds: 0, calls: 0, refused: 0, asked: 0, outcome: null, stop: null, tokens: null, error: null };
  let engine = null;
  try {
    writeFiles(dir, t.files);
    // A git repository, as real projects are: Enclawed then runs tests contained without asking
    // (what it can undo and confine), instead of needing a person for every run.
    gitInit(dir);
    engine = await openEngine({ projectDir: dir, stateDir: ensurePrivateDir(path.join(benchDir, "engine")), runId: `bench-${randomUUID()}`, approve: null, webSearch });
    const session = { messages: [] };
    try {
      const r = await runTask({ task: t.task, engine, server, ui: quietUi(), session, opts: { testCmd: t.test, stream: false, maxIterations, maxSeconds, commandTimeoutMs: 120_000 }, fetchImpl });
      out.outcome = r.outcome;
      out.stop = r.stopReason;
      out.calls = r.payload.calls.calls;
      out.refused = r.payload.calls.refused;
      out.asked = r.payload.calls.asked;
      out.tokens = session.usage ? { prompt: session.usage.prompt, completion: session.usage.completion } : null;
      // What happened, kept for runs that did not pass (calls, results and refusals, cut short).
      out.transcript = session.messages.slice(1).map((m) => ({
        role: m.role,
        text: String(typeof m.content === "string" ? m.content : "").slice(0, 600),
        ...(m.tool_calls ? { calls: m.tool_calls.map((c) => `${c.function.name} ${String(c.function.arguments).slice(0, 300)}`) } : {}),
      }));
    } catch (err) {
      out.error = err.message.split("\n")[0];
    }
    // The hidden checks, run as --verify-cmd runs: decided by Enclawed, contained.
    writeFiles(dir, t.hidden);
    const counts = { calls: 0, allowed: 0, asked: 0, refused: 0 };
    const v = await runVerify({ engine, o: { verifyCmd: t.check, commandTimeoutMs: 120_000 }, ui: quietUi(), counts });
    out.pass = v.exitCode === 0;
    out.status = out.pass ? "pass" : v.ran ? "fail" : "refused";
    if (out.pass) {
      delete out.transcript;
    }
    if (!v.ran) {
      out.error ??= `Enclawed did not allow the check (${v.answer}: ${v.codes.join(", ")})`;
    }
  } finally {
    out.seconds = Math.round((Date.now() - t0) / 100) / 10;
    await engine?.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

/** Run the suite (or `only` ids), `repeat` times; reports each result through onResult. */
// `webSearch`: the sessions' search setting (web.mjs searchConfigOf); tests pass one that refuses.
export async function runBench({ server, stateDir, suite = DEFAULT_SUITE, only = null, repeat = 1, onResult = null, maxSeconds = 300, fetchImpl = fetch, webSearch = null }) {
  const benchDir = ensurePrivateDir(path.join(stateDir, "bench"));
  const set = SUITES[suite];
  if (!set) {
    throw new Error(`no such suite ${suite}; the suites are: ${Object.keys(SUITES).join(", ")}`);
  }
  const all = [...SUITES.v1.tasks, ...SUITES.v2.tasks];
  const tasks = only ? all.filter((t) => only.includes(t.id)) : set.tasks;
  if (!tasks.length) {
    throw new Error(`no such task; the tasks are: ${all.map((t) => t.id).join(", ")}`);
  }
  const results = [];
  for (let r = 0; r < repeat; r++) {
    for (const t of tasks) {
      const res = await runOne(t, { server, benchDir, maxSeconds, fetchImpl, webSearch });
      results.push(res);
      onResult?.(res, t);
    }
  }
  const passed = results.filter((x) => x.pass).length;
  const w = await weightsOf(stateDir);
  const kinds = scoreByKind(results, tasks, w.weights);
  const summary = {
    version: only ? (tasks.every((t) => SUITES.v2.tasks.includes(t)) ? SUITES.v2.version : BENCH_VERSION) : set.version,
    suite: only ? null : suite,
    at: new Date().toISOString(),
    model: server.model,
    server: server.kind,
    adapter: server.adapter?.id ?? null,
    base_sha256: server.baseWeightsSha256 ?? null,
    tasks: tasks.length,
    repeat,
    passed,
    pass_rate: results.length ? passed / results.length : 0,
    by_kind: kinds.by,
    weighted: kinds.weighted,
    weights: kinds.weighted == null ? null : { source: w.source, sessions: w.sessions, values: w.weights },
    seconds: Math.round(results.reduce((s, x) => s + x.seconds, 0)),
    results,
  };
  const dir = ensurePrivateDir(path.join(benchDir, "results"));
  writeFileAtomic(path.join(dir, `${summary.at.replace(/[:.]/g, "-")}.json`), JSON.stringify(summary, null, 2), 0o600);
  return summary;
}

/** Earlier results, oldest first. */
export function benchHistory(stateDir) {
  const dir = path.join(stateDir, "bench", "results");
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  } catch {
    return [];
  }
}

/** `ccode bench [--tasks a,b] [--repeat N] [--model ID] [--base-url URL] | bench history | bench list` */
export async function benchCommand(rest, o, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const { stateDirOf } = await import("./state.mjs");
  const stateDir = stateDirReal(env);
  if (rest[0] === "list") {
    for (const [name, set] of Object.entries(SUITES)) {
      stdout.write(`${name} (${set.version}, ${set.tasks.length} tasks)${name === DEFAULT_SUITE ? ", the default" : ""}:\n`);
      for (const t of set.tasks) {
        stdout.write(`  ${t.id.padEnd(30)} ${(t.kind ?? "").padEnd(9)} ${t.title}\n`);
      }
    }
    return 0;
  }
  if (rest[0] === "history") {
    const h = benchHistory(stateDir);
    if (!h.length) {
      stdout.write("no benchmark results yet: ccode bench\n");
      return 0;
    }
    for (const r of h) {
      const wt = r.weighted == null ? "     " : `${(r.weighted * 100).toFixed(0).padStart(3)}%w`;
      stdout.write(`${r.at.slice(0, 16).replace("T", " ")}  ${String(r.passed).padStart(2)}/${r.results.length}  ${(r.pass_rate * 100).toFixed(0).padStart(3)}%  ${wt}  ${String(r.seconds).padStart(5)} s  ${r.model}${r.adapter && r.adapter !== r.model ? ` (${r.adapter})` : ""}  ${r.version}\n`);
    }
    return 0;
  }
  const { detectServer } = await import("./model-client.mjs");
  const { loadServers, modelToAsk, startServers } = await import("./servers.mjs");
  const { claimSession, removeSession } = await import("./lifecycle.mjs");
  const { configDirOf } = await import("./servers.mjs");
  const { gateNetwork, loadPolicy } = await import("./engine.mjs");
  const ungate = await gateNetwork((await loadPolicy({ flavor: "open", configDir: configDirOf(env) })).policy);
  let handle = null;
  let session = null;
  try {
    let server;
    const coder = o.baseUrl ? null : loadServers(env).find((x) => x.role === "coder");
    if (coder && coder.kind !== "url") {
      session = claimSession(path.join(ensurePrivateDir(path.join(stateDir, "sessions")), `bench-${process.pid}`));
      handle = startServers({ servers: [coder], stateDir, sessionDir: session, progress: (x, secs) => stdout.isTTY && stdout.write(`\r\x1b[2K  starting ${path.basename(x.model)} … ${secs} s`) });
      await handle.ready("coder");
      if (stdout.isTTY) {
        stdout.write("\r\x1b[2K");
      }
    }
    server = await detectServer({ baseUrl: o.baseUrl ?? coder?.baseUrl ?? null, model: o.model ?? modelToAsk(coder) });
    if (coder?.ctx) {
      server.maxModelLen ??= coder.ctx;
    }
    const only = o.tasks ? String(o.tasks).split(",").map((x) => x.trim()) : null;
    const repeat = o.repeat ? Math.max(1, Number(o.repeat)) : 1;
    const suite = o.suite ?? DEFAULT_SUITE;
    if (!SUITES[suite]) {
      throw new Error(`--suite must be one of ${Object.keys(SUITES).join(", ")}`);
    }
    const n = (only?.length ?? SUITES[suite].tasks.length) * repeat;
    stdout.write(`benchmark ${SUITES[suite].version}: ${n} task run(s) with ${server.model} (${server.kind}); each runs headless and contained by Enclawed, then hidden checks decide\n`);
    const before = benchHistory(stateDir).filter((r) => r.model === server.model && r.version === SUITES[suite].version && !r.suite === !only).at(-1);
    let i = 0;
    const r = await runBench({
      server,
      stateDir,
      suite,
      only,
      repeat,
      maxSeconds: server.kind === "airllm" ? 6 * 3600 : 300,
      onResult: (x) => {
        i++;
        const mark = x.status === "pass" ? "✓" : x.status === "refused" ? "⊘" : "✗";
        const tok = x.tokens ? `, ${Math.round((x.tokens.prompt + x.tokens.completion) / 100) / 10}k tokens` : "";
        stdout.write(`  ${mark} ${String(i).padStart(2)}/${n} ${x.id.padEnd(24)} ${String(x.seconds).padStart(5)} s, ${x.calls} call(s)${tok}${x.status === "refused" ? "  (Enclawed would not run the check)" : ""}${x.error && x.status !== "refused" ? `  (${x.error})` : ""}\n`);
      },
    });
    stdout.write(`\n${r.passed}/${r.results.length} passed (${Math.round(r.pass_rate * 100)}%) in ${r.seconds} s with ${server.model}${before ? `; last time ${before.passed}/${before.results.length} (${before.at.slice(0, 10)})` : ""}\n`);
    if (r.weighted != null) {
      const kinds = Object.entries(r.by_kind).map(([k, v]) => `${k} ${v.passed}/${v.runs}`).join(", ");
      stdout.write(`by kind: ${kinds}\nweighted by how coding work is split (${r.weights.source === "default" ? "a first estimate; your own split once 10 sessions are labeled" : `from ${r.weights.sessions} of your sessions`}): ${Math.round(r.weighted * 100)}%\n`);
    }
    stdout.write("compare with: ccode bench history\n");
    return 0;
  } catch (err) {
    stderr.write(`crowdcode: ${err.message.split("\n")[0]}\n`);
    return 1;
  } finally {
    if (handle) {
      const stopped = await handle.stop().catch(() => []);
      if (stopped.length) {
        stdout.write(`  stopped ${stopped.join(", ")}\n`);
      }
    }
    if (session) {
      removeSession(session);
    }
    ungate?.();
  }
}
