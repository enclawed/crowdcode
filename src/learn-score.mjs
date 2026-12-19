// The learning score: points for teaching the model (the person's feedback that makes it better)
// and for the model getting better (correcting itself, and learning rounds that pass the gate).
//
// Points are given for what improved, not for complaining: saying "that's wrong" earns nothing by
// itself; it earns when a better answer follows and is accepted (the correction became a lesson),
// and more when a training round learns from it and is kept. The model never loses points; where it
// stumbled (repeated itself, said it would act and did not) is counted, to show what it learns away.

import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "./state.mjs";

export const LEARN_POINTS = Object.freeze({
  // The person (teacher)
  correction: 5, // an answer called wrong, then a better one accepted: a preference pair for training
  approved: 1, // a session approved for fine-tuning (each)
  roundKept: 25, // a learning round with lessons of yours passed the gate and was kept
  lessonLearned: 2, // each new lesson in a kept round
  // The model (learner)
  selfCorrected: 10, // after "that's wrong", it looked it up and the new answer was accepted
  admittedUnknown: 3, // after "that's wrong", it said it does not know instead of making things up, and that was accepted
  roundImproved: 50, // a learning round that passed the gate (it is measurably no worse, and learned)
  benchTask: 10, // each more coding task solved (ccode bench) after a kept round
});

export const TEACHER_RANKS = Object.freeze([
  { name: "Tutor", at: 0 },
  { name: "Mentor", at: 30 },
  { name: "Coach", at: 100 },
  { name: "Professor", at: 300 },
  { name: "Sage", at: 800 },
]);

export const LEARNER_LEVELS = Object.freeze([
  { name: "Novice", at: 0 },
  { name: "Apprentice", at: 30 },
  { name: "Journeyman", at: 120 },
  { name: "Adept", at: 350 },
  { name: "Expert", at: 900 },
  { name: "Master", at: 2000 },
]);

export function levelOf(points, table) {
  let i = 0;
  while (i + 1 < table.length && points >= table[i + 1].at) {
    i++;
  }
  return { name: table[i].name, next: table[i + 1] ?? null, from: table[i].at };
}

export const scoreFile = (stateDir) => path.join(stateDir, "learning-score.json");

export function emptyScore() {
  return { version: 1, teacher: { points: 0, counts: {} }, models: {}, events: [], pending: null };
}

export function loadScore(stateDir) {
  try {
    const s = JSON.parse(fs.readFileSync(scoreFile(stateDir), "utf8"));
    return { ...emptyScore(), ...s, teacher: { points: 0, counts: {}, ...s?.teacher }, models: s?.models && typeof s.models === "object" ? s.models : {}, events: Array.isArray(s?.events) ? s.events : [] };
  } catch {
    return emptyScore();
  }
}

export function saveScore(stateDir, s) {
  ensurePrivateDir(stateDir);
  const file = scoreFile(stateDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

const MAX_EVENTS = 500;

/** Add points to the teacher ("teacher") or a model (its name); returns the points added. */
function award(s, who, kind, points, { now = new Date(), detail = null } = {}) {
  if (who === "teacher") {
    s.teacher.points += points;
    s.teacher.counts[kind] = (s.teacher.counts[kind] ?? 0) + 1;
  } else {
    const m = (s.models[who] ??= { points: 0, counts: {}, stumbles: {} });
    m.points += points;
    m.counts[kind] = (m.counts[kind] ?? 0) + 1;
  }
  s.events.push({ at: now.toISOString(), who, kind, points, ...(detail ? { detail } : {}) });
  if (s.events.length > MAX_EVENTS) {
    s.events.splice(0, s.events.length - MAX_EVENTS);
  }
  return points;
}

/**
 * After a task: what it means for the score. `task` is what the person typed, `learning` comes from
 * runTask (failedCheck, lookedUp, stumbles), `undone` when the person undid it. Returns the points
 * gained now ({ teacher, model }) and lines to show.
 *
 * A retry after "that's wrong" waits (pending) until the person's next message: if they do not say it
 * is wrong again, the new answer is accepted and the correction counts.
 */
export function noteTask(s, { model, outcome, learning = null, now = new Date() }) {
  const gained = { teacher: 0, model: 0, lines: [] };
  const m = (s.models[model] ??= { points: 0, counts: {}, stumbles: {} });
  for (const [k, v] of Object.entries(learning?.stumbles ?? {})) {
    if (v) {
      m.stumbles[k] = (m.stumbles[k] ?? 0) + 1;
    }
  }
  m.tasks = (m.tasks ?? 0) + 1;
  if (learning?.failedCheck && outcome !== "rolled-back") {
    s.pending = { model, at: now.toISOString(), lookedUp: Boolean(learning.lookedUp), admitted: Boolean(learning.admitted), retries: (s.pending?.model === model ? (s.pending.retries ?? 0) : 0) + 1 };
  }
  return gained;
}

/**
 * The person's next message, read against a pending retry: `wrongAgain` when they say it is wrong
 * again (the retry fails, and stays pending with the next one), else the retry is accepted.
 */
export function resolvePending(s, { wrongAgain, undone = false, now = new Date() }) {
  const gained = { teacher: 0, model: 0, lines: [] };
  const p = s.pending;
  if (!p || wrongAgain) {
    return gained;
  }
  s.pending = null;
  if (undone) {
    return gained;
  }
  gained.teacher += award(s, "teacher", "correction", LEARN_POINTS.correction, { now, detail: p.model });
  if (p.lookedUp) {
    gained.model += award(s, p.model, "selfCorrected", LEARN_POINTS.selfCorrected, { now });
    gained.lines.push(`the model corrected itself after your feedback: +${LEARN_POINTS.selfCorrected} for ${short(p.model)}`);
  } else if (p.admitted) {
    gained.model += award(s, p.model, "admittedUnknown", LEARN_POINTS.admittedUnknown, { now });
    gained.lines.push(`the model said it did not know instead of guessing: +${LEARN_POINTS.admittedUnknown} for ${short(p.model)}`);
  }
  gained.lines.unshift(`your correction is a lesson for the model: +${LEARN_POINTS.correction} teaching points · ${levelOf(s.teacher.points, TEACHER_RANKS).name}`);
  return gained;
}

/** Sessions approved for fine-tuning (training-review): a point each. */
export function noteApproved(s, n, { now = new Date() } = {}) {
  let g = 0;
  for (let i = 0; i < n; i++) {
    g += award(s, "teacher", "approved", LEARN_POINTS.approved, { now });
  }
  return g;
}

/**
 * A learning round passed the gate and was kept: the model improved. `lessons` new lessons,
 * `bench` ({ current: { passed }, candidate: { passed } }) when the coding tasks ran.
 */
export function noteRound(s, { model, round, lessons = 0, bench = null, now = new Date() }) {
  const gained = { teacher: 0, model: 0, lines: [] };
  gained.model += award(s, model, "roundImproved", LEARN_POINTS.roundImproved, { now, detail: round });
  const more = bench ? Math.max(0, (bench.candidate?.passed ?? 0) - (bench.current?.passed ?? 0)) : 0;
  if (more > 0) {
    gained.model += award(s, model, "benchTask", LEARN_POINTS.benchTask * more, { now, detail: `${more} more coding task(s)` });
  }
  if (lessons > 0) {
    gained.teacher += award(s, "teacher", "roundKept", LEARN_POINTS.roundKept, { now, detail: round });
    gained.teacher += award(s, "teacher", "lessonLearned", LEARN_POINTS.lessonLearned * lessons, { now, detail: `${lessons} lesson(s)` });
  }
  gained.lines.push(`${short(model)} learned (${round}): +${gained.model} · ${levelOf(s.models[model].points, LEARNER_LEVELS).name}`);
  if (gained.teacher) {
    gained.lines.push(`you taught it ${lessons} new lesson(s): +${gained.teacher} teaching points · ${levelOf(s.teacher.points, TEACHER_RANKS).name}`);
  }
  return gained;
}

const short = (model) => String(model ?? "the model").split("/").pop();

const bar = (fraction, width = 20) => {
  const n = Math.max(0, Math.min(width, Math.round(fraction * width)));
  return `${"█".repeat(n)}${"░".repeat(width - n)}`;
};

const progress = (points, table) => {
  const l = levelOf(points, table);
  if (!l.next) {
    return `${l.name} (top)`;
  }
  return `${l.name} ${bar((points - l.from) / (l.next.at - l.from))} ${l.next.at - points} to ${l.next.name}`;
};

/** The learning score as text (ccode learn, /learn). */
export function learnText(s) {
  const out = ["Learning score", ""];
  const c = s.teacher.counts;
  out.push(`  You, teaching: ${s.teacher.points} points · ${progress(s.teacher.points, TEACHER_RANKS)}`);
  out.push(`    corrections that became lessons: ${c.correction ?? 0} · sessions approved for training: ${c.approved ?? 0} · learning rounds with your lessons: ${c.roundKept ?? 0}`);
  const models = Object.entries(s.models).sort((a, b) => b[1].points - a[1].points);
  for (const [name, m] of models) {
    out.push("");
    out.push(`  ${short(name)}, learning: ${m.points} points · ${progress(m.points, LEARNER_LEVELS)}`);
    const k = m.counts ?? {};
    out.push(`    corrected itself: ${k.selfCorrected ?? 0} · said "I do not know": ${k.admittedUnknown ?? 0} · learning rounds kept: ${k.roundImproved ?? 0}`);
    const st = m.stumbles ?? {};
    const stumbles = [st.repeated ? `repeated an answer ${st.repeated}×` : null, st.announced ? `said it would act and did not ${st.announced}×` : null, st.unlooked ? `answered again without looking ${st.unlooked}×` : null].filter(Boolean);
    if (stumbles.length) {
      out.push(`    stumbles in ${m.tasks ?? 0} task(s) (what it learns away): ${stumbles.join(" · ")}`);
    }
  }
  if (s.pending) {
    out.push("", `  waiting: your next message tells whether the model's last retry was right (say it is wrong again if it is not).`);
  }
  out.push("", "  How points come: an answer you call wrong, then a better one you accept, +5 for you (and +10 for the model if it looked it up);");
  out.push("  each session approved for training +1; a learning round (ccode train) that passes the gate +50 for the model, +25 and +2 a lesson for you.");
  return out.join("\n");
}
