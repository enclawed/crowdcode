// Training candidates (DESIGN.md section 10, phase 3). Every finished task is
// kept locally as a candidate for incremental fine-tuning, unless the person
// turned it off (--no-keep-session). Nothing is trained on until the person
// approves that session (`crowdcode training approve RUN_ID`), and approval
// is revocable. A record in which the engine's credential detector finds any
// credential is dropped, not redacted-and-kept: only a tombstone (run id and
// the kinds found) is written. Records live under the private state directory
// (0700), each file 0600; they never leave the machine from here.

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./lifecycle.mjs";
import { loadScore, noteApproved, saveScore } from "./learn-score.mjs";
import { ensurePrivateDir } from "./state.mjs";

export const CANDIDATE_SCHEMA = "crowdcode-training-candidate-v1";
const ID = /^[0-9a-f-]{8,64}$/;

export function trainingDir(stateDir) {
  return ensurePrivateDir(path.join(stateDir, "training"));
}

const fileOf = (stateDir, runId) => {
  if (!ID.test(runId)) {
    throw new Error(`not a run id: ${runId}`);
  }
  return path.join(trainingDir(stateDir), `${runId}.json`);
};

function write(file, obj) {
  writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`, 0o600);
}

/**
 * Keep one finished task as a candidate. `findCredentials` is the engine's
 * detector. Returns { kept: true } or { kept: false, kinds } (dropped).
 */
export function saveCandidate({ stateDir, result, projectDir, receiptFile, findCredentials, conversationId = null, task = null, textMode = false, tools = null }) {
  const p = result.payload;
  const record = {
    schema: CANDIDATE_SCHEMA,
    run_id: p.run_id,
    created_at: p.created_at,
    status: "candidate",
    approved_at: null,
    // The conversation and what the person typed: a task undone or rolled back, then done
    // right in the next task, is a correction (finetune.mjs makes a preference pair of it).
    conversation_id: conversationId,
    task,
    text_mode: Boolean(textMode),
    // The tools the model was offered (training renders the session as the model saw it).
    tools,
    undone_at: null,
    project_dir: projectDir,
    receipt_file: receiptFile,
    model: p.model,
    engine: p.engine,
    outcome: p.outcome,
    stop_reason: p.guardrails.stop_reason,
    calls: p.calls,
    files_changed: p.project.files_changed,
    patch: JSON.parse(result.patch.text),
    messages: result.transcript,
  };
  const found = findCredentials(record);
  const file = fileOf(stateDir, p.run_id);
  if (found.removed > 0) {
    write(file, { schema: CANDIDATE_SCHEMA, run_id: p.run_id, created_at: p.created_at, status: "dropped", reason: "credential", kinds: found.kinds });
    return { kept: false, kinds: found.kinds };
  }
  write(file, record);
  return { kept: true };
}

export function listCandidates(stateDir) {
  const dir = trainingDir(stateDir);
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .map((n) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      } catch {
        return null;
      }
    })
    .filter((r) => r && r.schema === CANDIDATE_SCHEMA)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

export function readCandidate(stateDir, runId) {
  return JSON.parse(fs.readFileSync(fileOf(stateDir, runId), "utf8"));
}

/** Change a candidate record (labels: labels.mjs). */
export function updateCandidate(stateDir, runId, fn) {
  const file = fileOf(stateDir, runId);
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  write(file, fn(r));
}

/** The person undid this run (/undo): its result was not what they wanted. */
export function markUndone(stateDir, runId) {
  let r;
  try {
    r = readCandidate(stateDir, runId);
  } catch {
    return false; // not kept (--no-keep-session, or dropped)
  }
  if (r.schema !== CANDIDATE_SCHEMA || r.status === "dropped") {
    return false;
  }
  r.undone_at = new Date().toISOString();
  write(fileOf(stateDir, runId), r);
  return true;
}

/** The person said this run's answer was wrong: a failed check, learned from as a mistake (a rejected attempt). */
export function markContradicted(stateDir, runId, words = null) {
  let r;
  try {
    r = readCandidate(stateDir, runId);
  } catch {
    return false; // not kept (--no-keep-session, or dropped)
  }
  if (r.schema !== CANDIDATE_SCHEMA || r.status === "dropped") {
    return false;
  }
  r.contradicted_at = new Date().toISOString();
  r.contradicted_by = typeof words === "string" ? words.slice(0, 500) : null;
  write(fileOf(stateDir, runId), r);
  return true;
}

/** Approve every candidate not approved yet (dropped ones never). Returns how many. */
export function approveAll(stateDir) {
  let n = 0;
  for (const r of listCandidates(stateDir)) {
    if (r.status === "candidate") {
      setApproval(stateDir, r.run_id, true);
      n++;
    }
  }
  return n;
}

/** The person approves (true) or revokes (false) one session for training. */
export function setApproval(stateDir, runId, approved) {
  const file = fileOf(stateDir, runId);
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  if (r.status === "dropped") {
    throw new Error(`${runId} was dropped (it held a credential: ${r.kinds.join(", ")}); it can never be used for training`);
  }
  const first = approved && r.status !== "approved" && !r.scored_at;
  r.status = approved ? "approved" : "candidate";
  r.approved_at = approved ? new Date().toISOString() : null;
  if (first) {
    r.scored_at = r.approved_at; // a session earns its teaching point once, even if approved again later
  }
  write(file, r);
  if (first) {
    try {
      const sc = loadScore(stateDir);
      noteApproved(sc, 1);
      saveScore(stateDir, sc);
    } catch {
      // the score is a bonus
    }
  }
  return r;
}
