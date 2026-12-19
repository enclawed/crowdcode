// The learning score: points for teaching the model and for the model learning.

import assert from "node:assert/strict";
import test from "node:test";
import { LEARN_POINTS, emptyScore, learnText, levelOf, LEARNER_LEVELS, loadScore, noteApproved, noteRound, noteTask, resolvePending, saveScore, TEACHER_RANKS } from "../src/learn-score.mjs";
import { tmpRoot } from "./helpers.mjs";

const M = "Qwen/Qwen2.5-Coder-1.5B-Instruct";

test("saying \"wrong\" earns nothing by itself; an accepted retry earns the person and (if it looked it up) the model", () => {
  const s = emptyScore();
  noteTask(s, { model: M, outcome: "kept-unverified", learning: { failedCheck: false } });
  assert.equal(s.pending, null);
  noteTask(s, { model: M, outcome: "kept-unverified", learning: { failedCheck: true, lookedUp: false } });
  assert.equal(resolvePending(s, { wrongAgain: true }).teacher, 0, "wrong again: nothing yet");
  assert.ok(s.pending);
  noteTask(s, { model: M, outcome: "kept-unverified", learning: { failedCheck: true, lookedUp: true, stumbles: { repeated: true } } });
  assert.equal(s.pending.retries, 2);
  const g = resolvePending(s, { wrongAgain: false });
  assert.equal(g.teacher, LEARN_POINTS.correction);
  assert.equal(g.model, LEARN_POINTS.selfCorrected);
  assert.equal(s.pending, null);
  assert.equal(s.models[M].stumbles.repeated, 1);
  assert.match(g.lines.join("\n"), /corrected itself/);
});

test("\"I do not know\" accepted earns a little; an undone retry earns nothing", () => {
  const s = emptyScore();
  noteTask(s, { model: M, outcome: "kept", learning: { failedCheck: true, lookedUp: false, admitted: true } });
  assert.equal(resolvePending(s, { wrongAgain: false }).model, LEARN_POINTS.admittedUnknown);
  noteTask(s, { model: M, outcome: "kept", learning: { failedCheck: true, lookedUp: true } });
  const g = resolvePending(s, { wrongAgain: false, undone: true });
  assert.equal(g.teacher + g.model, 0);
  assert.equal(s.pending, null);
});

test("a kept learning round: points for the model, more for each coding task gained, and the person's lessons", () => {
  const s = emptyScore();
  const g = noteRound(s, { model: M, round: "crowdcode-lora-r0001", lessons: 3, bench: { current: { passed: 10 }, candidate: { passed: 12 } } });
  assert.equal(g.model, LEARN_POINTS.roundImproved + 2 * LEARN_POINTS.benchTask);
  assert.equal(g.teacher, LEARN_POINTS.roundKept + 3 * LEARN_POINTS.lessonLearned);
  assert.equal(noteRound(emptyScore(), { model: M, round: "r", lessons: 0, bench: { current: { passed: 12 }, candidate: { passed: 11 } } }).model, LEARN_POINTS.roundImproved);
});

test("ranks and levels, saving and the text", () => {
  assert.equal(levelOf(0, TEACHER_RANKS).name, "Tutor");
  assert.equal(levelOf(100, TEACHER_RANKS).name, "Coach");
  assert.equal(levelOf(5000, LEARNER_LEVELS).name, "Master");
  const dir = tmpRoot();
  const s = loadScore(dir);
  noteApproved(s, 3);
  noteRound(s, { model: M, round: "r1", lessons: 1 });
  saveScore(dir, s);
  const again = loadScore(dir);
  assert.equal(again.teacher.points, 3 + LEARN_POINTS.roundKept + LEARN_POINTS.lessonLearned);
  const t = learnText(again);
  assert.match(t, /You, teaching: 30 points/);
  assert.match(t, /Qwen2\.5-Coder-1\.5B-Instruct, learning: 50 points/);
});

test("approving a session earns its point once", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { setApproval, trainingDir } = await import("../src/training.mjs");
  const dir = tmpRoot();
  const id = "00000000-0000-0000-0000-000000000002";
  fs.writeFileSync(path.join(trainingDir(dir), `${id}.json`), JSON.stringify({ schema: "crowdcode-training-candidate-v1", run_id: id, status: "candidate" }));
  setApproval(dir, id, true);
  setApproval(dir, id, false);
  setApproval(dir, id, true);
  assert.equal(loadScore(dir).teacher.points, LEARN_POINTS.approved);
});
