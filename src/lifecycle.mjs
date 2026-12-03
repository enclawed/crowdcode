// Starting clean and closing clean, on every OS.
//
// - Child processes: every process CrowdCode™ starts (contained commands,
//   clipboard readers, pdftotext) is tracked, and whatever is still running
//   when CrowdCode™ closes is killed with its whole process group.
// - Sessions: each session owns a directory under the state directory with
//   an owner file (pid, host, start time). A directory whose owner is gone is
//   stale: the next start cleans it up.
// - Run journal: while a task runs, `run.json` in the session directory
//   records the project, its state before the run, every write the engine
//   decided and what each written file held afterwards. A run that ends
//   normally removes it. If CrowdCode™ dies mid-run (killed, power lost), the
//   next start finds it and rolls that run back, as an interrupted run is,
//   leaving alone any file changed since (engine.mjs recoverRun).
//
// Node built-ins only.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensurePrivateDir } from "./state.mjs";
import { hasProc } from "./platform.mjs";

// ---------- child processes ----------

const children = new Set();

/** Track a child process until it exits; `group`: it leads its own process group (detached). */
export function trackChild(child, { group = false } = {}) {
  const entry = { child, group };
  children.add(entry);
  child.once("exit", () => children.delete(entry));
  child.once("error", () => children.delete(entry));
  return child;
}

/** Kill every tracked child (and its group) that is still running. Returns how many. */
export function killChildren() {
  let n = 0;
  for (const { child, group } of children) {
    if (child.exitCode !== null || child.signalCode !== null) {
      continue;
    }
    n++;
    try {
      if (group && process.platform !== "win32") {
        process.kill(-child.pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      // already gone
    }
  }
  children.clear();
  return n;
}

// ---------- files written whole ----------

/** Write a file atomically (temporary file in the same directory, then rename). */
export function writeFileAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

export const fileSha256 = (file) => {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
};

// ---------- sessions ----------

const OWNER = "owner.json";
const JOURNAL = "run.json";

/** Is the process that wrote this owner record still running? */
export function ownerAlive(owner, { host = os.hostname(), alive = pidAlive } = {}) {
  if (!owner || typeof owner.pid !== "number") {
    return false;
  }
  if (owner.host && owner.host !== host) {
    return true; // another machine's session (a shared state directory): not ours to judge
  }
  return alive(owner.pid);
}

function pidAlive(pid) {
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err.code === "EPERM";
  }
  // A recycled pid: on Linux, check that it is still a Node process.
  if (hasProc()) {
    try {
      return /node/.test(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"));
    } catch {
      return false;
    }
  }
  return true;
}

/** Claim a session directory for this process. */
export function claimSession(sessionDir) {
  ensurePrivateDir(sessionDir);
  writeFileAtomic(path.join(sessionDir, OWNER), JSON.stringify({ pid: process.pid, host: os.hostname(), started: new Date().toISOString() }));
  return sessionDir;
}

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

/**
 * Session directories whose owner is gone: [{ dir, journal }] (journal: an
 * unfinished run, or null). A directory without an owner file is from an
 * older CrowdCode™ and is stale too.
 */
export function staleSessions(stateDir, opts) {
  const root = path.join(stateDir, "sessions");
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const dir = path.join(root, name);
    if (!fs.lstatSync(dir).isDirectory() || ownerAlive(readJson(path.join(dir, OWNER)), opts)) {
      continue;
    }
    out.push({ dir, journal: readJson(path.join(dir, JOURNAL)) });
  }
  return out;
}

/** Remove a session directory (best effort; never follows a link out of it). */
export function removeSession(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

/** Leftover temporary files of atomic writes by processes that are gone. */
export function removeStaleTemps(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const m = /\.(\d+)\.tmp$/.exec(n);
    // NAME.PID.tmp: its writer is gone; NAME.tmp: left by an older CrowdCode™.
    if ((m && !pidAlive(Number(m[1]))) || (!m && n.endsWith(".tmp"))) {
      fs.rmSync(path.join(dir, n), { force: true });
    }
  }
}

/**
 * The journal of the run in progress, in the session directory. begin() at
 * the start of a run, write() after each decided write (with what the file
 * holds now), end() when the run has been kept or rolled back.
 */
export function runJournal(sessionDir) {
  const file = path.join(sessionDir, JOURNAL);
  let state = null;
  const save = () => writeFileAtomic(file, JSON.stringify(state));
  return {
    file,
    begin({ runId, projectDir, preStateSha256 }) {
      state = { run_id: runId, project_dir: projectDir, pre_state_sha256: preStateSha256, started: new Date().toISOString(), targets: [], after: {} };
      save();
    },
    /** The engine decided these writes (recorded before they happen). */
    decided(targets) {
      if (!state) return;
      state.targets.push(...targets);
      save();
    },
    /** A decided write happened: what each of its files holds now. */
    wrote(paths) {
      if (!state) return;
      for (const p of paths) {
        state.after[p] = fileSha256(p);
      }
      save();
    },
    end() {
      state = null;
      fs.rmSync(file, { force: true });
    },
    get active() {
      return state !== null;
    },
    get state() {
      return state;
    },
  };
}
