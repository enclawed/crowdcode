// Live (rollout-loop) learning: a session the person opted in learns from its own tasks while
// it runs (internal/train-everywhere.md, section 7; decided by the owner on 2026-12-18).
//
// - Opt-in per session: off unless `--learn`, `/learn on`, or "learn": true in config.json.
// - Each task is a rollout. Its reward comes from what CrowdCode™ already knows: the verify
//   command passed (+1), the change kept without a verify command (+0.5, once the person keeps
//   it: the next task starts or the session ends without /undo), a finish check that found
//   debugging output (-0.5); a rollback, a refused call, /undo or "that's wrong" (-1). An
//   attempt undone and redone in the same conversation is a preference pair (finetune.mjs
//   lessonsFrom, as `ccode train` makes them).
// - Updates: a round of `ccode train` (finetune.mjs trainCommand with o.live) in the
//   background, next to the running models: the session's new lessons, each weighted by its
//   reward, plus earlier lessons replayed; the trainer's tiers with a GPU memory cap so serving
//   keeps working; the same regression gate. A round that fails the gate is dropped, never served.
// - Use: vLLM loads the kept round and the session switches to it at its next request;
//   llama.cpp, Ollama and MLX pick it up at the next task (the server restarted with it, or
//   Ollama's model built with it).
// - Afterwards a live round is a round like any other (ccode adapters, ccode adapters remove);
//   the session's tasks it learned are approved for it (the opt-in counts for that only).
// - A rollout holding a credential is never kept (training.mjs saveCandidate drops it), so
//   it is never learned from. Enclawed's audit log records every live round and every opt-in
//   (engine.record); CrowdCode™ adds no security logic of its own.

import fs from "node:fs";
import path from "node:path";
import { lessonsFrom } from "./finetune.mjs";
import { ensurePrivateDir } from "./state.mjs";
import { readCandidate, updateCandidate } from "./training.mjs";

/**
 * A rollout's reward: { reward, why, confirmed }. `r`: { outcome, verify, refused, finishCheck,
 * undone, contradicted }. Kept without a verify command counts once the person keeps it (confirmed).
 */
export function rewardOf({ outcome, verify = null, refused = 0, finishCheck = false, undone = false, contradicted = false, kept = false } = {}) {
  if (undone) {
    return { reward: -1, why: "undone with /undo", confirmed: true };
  }
  if (contradicted) {
    return { reward: -1, why: "you said it was wrong", confirmed: true };
  }
  if (refused > 0) {
    return { reward: -1, why: "Enclawed refused a call", confirmed: true };
  }
  if (outcome === "rolled-back") {
    return { reward: -1, why: verify?.ran && verify.exit_code !== 0 ? "the verify command failed" : "rolled back", confirmed: true };
  }
  if (outcome !== "kept" && outcome !== "kept-unverified") {
    return { reward: 0, why: outcome ?? "no outcome", confirmed: true };
  }
  let reward = outcome === "kept" ? 1 : 0.5;
  let why = outcome === "kept" ? "the verify command passed" : "you kept the result";
  if (finishCheck) {
    reward -= 0.5;
    why += "; the finish check found debugging output";
  }
  return { reward, why, confirmed: outcome === "kept" || kept };
}

/** The reward of a task as it ended (runTask's result `r`). */
export function rewardOfRun(r) {
  const p = r.payload ?? {};
  return rewardOf({ outcome: r.outcome, verify: p.verify, refused: p.calls?.refused ?? 0, finishCheck: (p.steps?.chain ?? []).some((s) => s.type === "finish-check") });
}

/** Whether live learning is on by default for sessions (config.json "learn": true). */
export function learnSetting(configDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8"))?.learn === true;
  } catch {
    return false;
  }
}

/**
 * This session's lessons for its next live round: lessonsFrom over its own kept rollouts (as if
 * approved: the opt-in approves them for live rounds), each example weighted by its reward;
 * unconfirmed or unrewarded examples are left out (pairs keep weight 1).
 */
export function liveLessons(cands) {
  const own = cands.filter((c) => c.live && c.status !== "dropped" && Array.isArray(c.messages));
  const reward = new Map(own.map((c) => [c.run_id, c.live]));
  const out = [];
  for (const l of lessonsFrom(own.map((c) => ({ ...c, status: "approved" })))) {
    if (l.kind === "pair") {
      out.push({ ...l, weight: 1 });
      continue;
    }
    const r = reward.get(l.run_ids[0]);
    if (r && r.confirmed && r.reward > 0) {
      out.push({ ...l, weight: r.reward });
    }
  }
  return out;
}

/** The GPU memory a live round may use next to serving: what is free now, less a margin (nvidia-smi); null: no cap (no NVIDIA GPU). */
export function liveGpuLimitGb({ freeMiB = null, setting = null } = {}) {
  if (setting > 0) {
    return setting;
  }
  if (!(freeMiB > 0)) {
    return null;
  }
  // 85% of what is free, at least 1 GB left for the serving runtime's own growth (KV cache, Ollama's loads).
  return Math.max(0.5, Math.round(Math.min((freeMiB / 1024) * 0.85, freeMiB / 1024 - 1) * 10) / 10);
}

/**
 * The session's live learner. `train(o, io)`: finetune.mjs trainCommand; `record(type, payload)`:
 * Enclawed's audit log (engine.record); `notice(text)`: a line in the session; `gpuFreeMiB()`:
 * free GPU memory now. Returns { on, set(on), noteTask, noteUndo, noteWrong, beforeTask, drain, stop, status, rounds }.
 */
export function liveLearner({ stateDir, env, sessionId, train, record = async () => {}, notice = () => {}, gpuFreeMiB = async () => null, gpuLimitSetting = null, keepSession = true }) {
  // Each round's log, made with the first round (a session that never trains leaves nothing).
  const dir = path.join(stateDir, "live", sessionId);
  const state = { on: false, busy: null, queued: false, pending: null, rounds: [], unconfirmed: new Set(), abort: new AbortController() };
  const runIds = new Set();

  const read = (id) => {
    try {
      return readCandidate(stateDir, id);
    } catch {
      return null; // not kept (a credential in it), or gone
    }
  };
  const mark = (runId, live) => updateCandidate(stateDir, runId, (c) => ({ ...c, live: { ...live, session: sessionId } }));

  async function round() {
    const cands = [...runIds].map(read).filter(Boolean);
    const lessons = liveLessons(cands);
    if (!lessons.length) {
      return null;
    }
    const n = state.rounds.length + 1;
    ensurePrivateDir(path.join(stateDir, "live"));
    ensurePrivateDir(dir);
    const log = path.join(dir, `round-${String(n).padStart(3, "0")}.log`);
    const fd = fs.openSync(log, "a", 0o600);
    const io = { write: (t) => fs.writeSync(fd, String(t)) };
    let report = null;
    const gpuLimitGb = liveGpuLimitGb({ freeMiB: await gpuFreeMiB().catch(() => null), setting: gpuLimitSetting });
    notice(`learning from this session: training round ${n} in the background (${lessons.length} lesson(s)${gpuLimitGb ? `, at most ${gpuLimitGb} GB of GPU memory` : ""}; the model may be slower meanwhile)`);
    let code;
    try {
      code = await train({ live: { session: sessionId, lessons, signal: state.abort.signal, onReport: (r) => (report = r) }, bench: false, gpuLimitGb, keepServers: true }, { env, stdout: io, stderr: io, ask: null });
    } catch (err) {
      io.write(`${err.stack ?? err.message}\n`);
      code = 1;
    } finally {
      fs.closeSync(fd);
    }
    const entry = { n, log, result: report?.result ?? (code === 0 ? "nothing" : "failed"), round: report?.round ?? null, reasons: report?.gate?.reasons ?? (report?.error ? [report.error] : []), tier: report?.train?.tier ?? report?.tier ?? null, gate: report?.gate?.report ?? null, runs: [...new Set(lessons.flatMap((l) => l.run_ids))] };
    if (entry.result === "nothing") {
      return null;
    }
    state.rounds.push(entry);
    await record("training.live.round", { session: sessionId, live_round: n, result: entry.result, round: entry.round, tier: entry.tier, runs: entry.runs, reasons: entry.reasons }).catch(() => {});
    if (entry.result === "kept") {
      // The session's tasks it learned: approved for this round (the opt-in), so they are shown and replayed like any other.
      for (const id of entry.runs) {
        updateCandidate(stateDir, id, (c) => (c.status === "candidate" ? { ...c, status: "approved", approved_at: new Date().toISOString(), approved_by: "live" } : c));
      }
      state.pending = entry.round;
      notice(`learning from this session: round ${n} kept (${entry.round}); it is used from the next task`);
    } else if (entry.result === "rejected") {
      notice(`learning from this session: round ${n} not kept (${entry.reasons.join("; ") || "it did not pass the check"}); the model stays as it was`);
    } else {
      notice(`learning from this session: round ${n} did not finish (${entry.reasons[0]?.split("\n")[0] ?? entry.result}); details in ${log}`);
    }
    return entry;
  }

  function schedule() {
    if (!state.on) {
      return;
    }
    if (state.busy) {
      state.queued = true;
      return;
    }
    state.busy = (async () => {
      try {
        do {
          state.queued = false;
          await round();
        } while (state.queued && state.on && !state.abort.signal.aborted);
      } finally {
        state.busy = null;
      }
    })();
  }

  /** Kept-unverified rollouts the person kept (no /undo before the next task): now they count. */
  function confirmPending() {
    for (const id of state.unconfirmed) {
      const c = read(id);
      if (c?.live && !c.undone_at && !c.contradicted_at) {
        mark(id, { ...c.live, confirmed: true, why: "you kept the result" });
      }
    }
    const had = state.unconfirmed.size > 0;
    state.unconfirmed.clear();
    return had;
  }

  return {
    get on() {
      return state.on;
    },
    get rounds() {
      return state.rounds;
    },
    dir,
    /** /learn on|off, --learn, the setting. Returns a plain-words line. */
    async set(on) {
      if (on && !keepSession) {
        return "learning needs this session's tasks kept (it was started with --no-keep-session)";
      }
      if (state.on === on) {
        return `learning from this session is already ${on ? "on" : "off"}`;
      }
      state.on = on;
      await record(on ? "training.live.on" : "training.live.off", { session: sessionId }).catch(() => {});
      if (on) {
        schedule();
      }
      return on
        ? "learning from this session: on. Each task you keep (the verify command passing counts most) trains the model a little in the background; a round is used only if it passes the regression check. /learn off stops it."
        : "learning from this session: off (rounds already kept stay; ccode adapters lists them)";
    },
    /** A task ended (its candidate kept or not); `candidateKept`: saveCandidate kept it (no credential in it). */
    noteTask(r, { candidateKept }) {
      const hadPending = confirmPending();
      if (!candidateKept || !r?.payload?.run_id) {
        if (hadPending) {
          schedule();
        }
        return null;
      }
      const runId = r.payload.run_id;
      if (!state.on) {
        return null;
      }
      const rw = rewardOfRun(r);
      runIds.add(runId);
      mark(runId, rw);
      if (!rw.confirmed && rw.reward > 0) {
        state.unconfirmed.add(runId);
      }
      if (rw.confirmed || hadPending) {
        schedule();
      }
      return rw;
    },
    /** /undo of a run of this session: a negative reward (and a pair, when it is redone). */
    noteUndo(runId) {
      if (runIds.has(runId)) {
        state.unconfirmed.delete(runId);
        mark(runId, rewardOf({ undone: true }));
      }
    },
    /** "that's wrong" about a run of this session. */
    noteWrong(runId) {
      if (runIds.has(runId)) {
        state.unconfirmed.delete(runId);
        mark(runId, rewardOf({ contradicted: true }));
      }
    },
    /** Before a task: a kept round not in use yet is switched to (`use(round)`: the runtime's way). */
    async beforeTask(use) {
      if (!state.pending) {
        return null;
      }
      const name = state.pending;
      state.pending = null;
      try {
        await use(name);
        return name;
      } catch (err) {
        notice(`learning from this session: ${name} could not be put in use now (${err.message.split("\n")[0]}); your next session uses it`);
        return null;
      }
    },
    /** Wait for the round in progress (a headless session waits for it before it ends). */
    async drain() {
      confirmPending() && schedule();
      while (state.busy) {
        await state.busy;
      }
    },
    stop() {
      state.on = false;
      state.abort.abort();
    },
    /** One line: "learning from this session: on; round 3 kept, training round 4 …". */
    status() {
      if (!state.on && !state.rounds.length) {
        return "learning from this session: off (/learn on to start)";
      }
      const kept = state.rounds.filter((x) => x.result === "kept").length;
      const last = state.rounds.at(-1);
      const parts = [`learning from this session: ${state.on ? "on" : "off"}`];
      if (last) {
        parts.push(`round ${last.n} ${last.result === "kept" ? "kept" : last.result === "rejected" ? "not kept" : "did not finish"}`);
        parts.push(`${kept} of ${state.rounds.length} round(s) kept`);
      }
      if (state.busy) {
        parts.push(`training round ${state.rounds.length + 1} …`);
      }
      return parts.join("; ");
    },
  };
}

/** The live rounds of every session (their manifests' `live`), for `ccode training`. */
export function liveRounds(rounds) {
  return rounds.filter((r) => r.manifest?.live).map((r) => ({ name: r.name, session: r.manifest.live.session, runs: r.manifest.live.run_ids ?? [], created: r.manifest.created }));
}

