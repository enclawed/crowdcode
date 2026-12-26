// Live (rollout-loop) learning (live-learn.mjs; internal/train-everywhere.md section 7):
// rewards from what CrowdCode™ already knows, opt-in per session, credentials kept out, and
// the worker: a round trained in the background, put in use only after it passed the gate.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { learnSetting, liveGpuLimitGb, liveLearner, liveLessons, rewardOf, rewardOfRun } from "../src/live-learn.mjs";
import { markUndone, readCandidate, saveCandidate } from "../src/training.mjs";
import fs from "node:fs";
import { tmpRoot } from "./helpers.mjs";

/** A finished task as runTask returns it. */
function run({ outcome = "kept", verifyExit = 0, refused = 0, finishCheck = false, conv = "c1", task = "add a function", answer = "done", at = null } = {}) {
  const id = randomUUID();
  return {
    outcome,
    stopReason: "done",
    payload: {
      run_id: id,
      created_at: at ?? new Date().toISOString(),
      model: { id: "m" },
      engine: { package: "enclawed" },
      outcome,
      guardrails: { stop_reason: "done" },
      calls: { calls: 2, asked: 0, refused },
      project: { files_changed: ["a.py"] },
      verify: { command: "pytest", ran: true, exit_code: verifyExit },
      steps: { chain: finishCheck ? [{ type: "model" }, { type: "finish-check", found: 1 }] : [{ type: "model" }] },
    },
    patch: { text: "{}" },
    transcript: [
      { role: "system", content: "You are CrowdCode." },
      { role: "user", content: task },
      { role: "assistant", content: answer },
    ],
    conv,
  };
}

const noSecrets = () => ({ removed: 0, kinds: [] });
const keep = (stateDir, r, find = noSecrets) => saveCandidate({ stateDir, result: r, projectDir: "/p", receiptFile: "/r", findCredentials: find, conversationId: r.conv, task: r.transcript[1].content, tools: null }).kept;

test("rewards: verify passed +1, kept without a verify command +0.5 once kept, finish check -0.5; rollback, refusal, /undo, wrong -1", () => {
  assert.deepEqual(rewardOf({ outcome: "kept" }), { reward: 1, why: "the verify command passed", confirmed: true });
  const unverified = rewardOf({ outcome: "kept-unverified" });
  assert.equal(unverified.reward, 0.5);
  assert.equal(unverified.confirmed, false, "counted once the person keeps it");
  assert.equal(rewardOf({ outcome: "kept-unverified", kept: true }).confirmed, true);
  assert.equal(rewardOf({ outcome: "kept", finishCheck: true }).reward, 0.5);
  assert.match(rewardOf({ outcome: "kept", finishCheck: true }).why, /finish check/);
  assert.equal(rewardOf({ outcome: "rolled-back", verify: { ran: true, exit_code: 1 } }).why, "the verify command failed");
  assert.equal(rewardOf({ outcome: "rolled-back" }).reward, -1);
  assert.equal(rewardOf({ outcome: "kept", refused: 1 }).why, "Enclawed refused a call");
  assert.equal(rewardOf({ outcome: "kept", undone: true }).reward, -1);
  assert.equal(rewardOf({ outcome: "kept", contradicted: true }).why, "you said it was wrong");
  assert.equal(rewardOfRun(run({ finishCheck: true })).reward, 0.5, "read from the run's step chain");
  assert.equal(rewardOfRun(run({ outcome: "rolled-back", verifyExit: 1 })).reward, -1);
});

test("lessons: kept rollouts weighted by reward, unconfirmed or negative ones left out, undo then redo is a pair", () => {
  const t = Date.now();
  const c = (o) => ({ status: "candidate", messages: [{ role: "system", content: "s" }, { role: "user", content: o.task ?? "t" }, { role: "assistant", content: o.answer ?? "a" }], conversation_id: o.conv ?? "c", created_at: new Date(t + (o.i ?? 0) * 1000).toISOString(), run_id: o.id, outcome: o.outcome ?? "kept", undone_at: o.undone ? "x" : null, live: o.live });
  const cands = [
    c({ id: "r1", i: 0, live: { reward: 1, confirmed: true } }),
    c({ id: "r2", i: 1, conv: "d", live: { reward: 0.5, confirmed: false } }),
    c({ id: "r3", i: 2, conv: "e", outcome: "kept", undone: true, live: { reward: -1, confirmed: true }, answer: "bad" }),
    c({ id: "r4", i: 3, conv: "e", live: { reward: 0.5, confirmed: true }, answer: "good" }),
    c({ id: "r5", i: 4, conv: "f" }), // not this session's (no live mark): never in its rounds
  ];
  const ls = liveLessons(cands);
  const sft = ls.filter((l) => l.kind === "sft");
  assert.deepEqual(sft.map((l) => [l.run_ids[0], l.weight]).sort(), [["r1", 1], ["r4", 0.5]]);
  const pairs = ls.filter((l) => l.kind === "pair");
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0].run_ids, ["r3", "r4"]);
  assert.equal(pairs[0].weight, 1);
  assert.equal(pairs[0].example.rejected[0].content, "bad");
});

test("opt-in: nothing is learned unless the session turns it on; --no-keep-session cannot; the setting turns it on for every session", async () => {
  const stateDir = tmpRoot();
  const calls = [];
  const audit = [];
  const l = liveLearner({ stateDir, env: {}, sessionId: "s1", train: async (o) => calls.push(o) && 0, record: async (t, p) => audit.push([t, p]) });
  const r = run();
  assert.equal(l.noteTask(r, { candidateKept: keep(stateDir, r) }), null, "off: no reward kept, nothing trained");
  await l.drain();
  assert.equal(calls.length, 0);
  assert.equal(readCandidate(stateDir, r.payload.run_id).live, undefined);
  assert.match(await l.set(true), /on\. Each task you keep/);
  assert.deepEqual(audit[0], ["training.live.on", { session: "s1" }], "Enclawed's audit log records the opt-in");
  const off = liveLearner({ stateDir, env: {}, sessionId: "s2", train: async () => 0, keepSession: false });
  assert.match(await off.set(true), /--no-keep-session/);
  assert.equal(off.on, false);
  const cfg = tmpRoot();
  assert.equal(learnSetting(cfg), false);
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ servers: [], learn: true }));
  assert.equal(learnSetting(cfg), true);
});

test("credentials: a rollout holding one is never kept, so never learned from", async () => {
  const stateDir = tmpRoot();
  const calls = [];
  const l = liveLearner({ stateDir, env: {}, sessionId: "s1", train: async (o) => (calls.push(o), 0) });
  await l.set(true);
  const r = run({ answer: "token ghp_x" });
  const kept = keep(stateDir, r, () => ({ removed: 1, kinds: ["github-token"] }));
  assert.equal(kept, false);
  assert.equal(l.noteTask(r, { candidateKept: kept }), null);
  await l.drain();
  assert.equal(calls.length, 0, "no round: the only rollout held a credential");
  assert.equal(readCandidate(stateDir, r.payload.run_id).status, "dropped");
});

test("worker: a round trains in the background, its lessons weighted; it is used only after passing the gate, then recorded", async () => {
  const stateDir = tmpRoot();
  const seen = [];
  const audit = [];
  const notes = [];
  let verdict = "kept";
  const train = async (o) => {
    seen.push(o);
    await new Promise((res) => setTimeout(res, 20)); // in the background: the session goes on
    o.live.onReport({ result: verdict, round: verdict === "kept" ? `crowdcode-lora-r000${seen.length}` : null, gate: { reasons: verdict === "kept" ? [] : ["it forgot earlier lessons"], report: {} }, train: { tier: "qlora" } });
    return verdict === "kept" ? 0 : 1;
  };
  const l = liveLearner({ stateDir, env: {}, sessionId: "s1", train, record: async (t, p) => audit.push([t, p]), notice: (t) => notes.push(t), gpuFreeMiB: async () => 20480 });
  await l.set(true);
  const r1 = run();
  const rw = l.noteTask(r1, { candidateKept: keep(stateDir, r1) });
  assert.equal(rw.reward, 1);
  assert.equal(readCandidate(stateDir, r1.payload.run_id).live.session, "s1");
  assert.match(l.status(), /training round 1/);
  await l.drain();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].live.session, "s1");
  assert.equal(seen[0].live.lessons.length, 1);
  assert.equal(seen[0].live.lessons[0].weight, 1);
  assert.equal(seen[0].bench, false, "no benchmark in the background");
  assert.equal(seen[0].gpuLimitGb, 17, "85% of the free GPU memory: serving keeps working");
  assert.ok(notes.some((n) => /round 1 kept \(crowdcode-lora-r0001\)/.test(n)), notes.join("\n"));
  assert.equal(readCandidate(stateDir, r1.payload.run_id).approved_by, "live", "the opt-in approves the tasks a kept live round learned");
  assert.deepEqual(audit.find((a) => a[0] === "training.live.round")[1], { session: "s1", live_round: 1, result: "kept", round: "crowdcode-lora-r0001", tier: "qlora", runs: [r1.payload.run_id], reasons: [] });
  // Put in use at the next task, once.
  const used = [];
  assert.equal(await l.beforeTask(async (n) => used.push(n)), "crowdcode-lora-r0001");
  assert.equal(await l.beforeTask(async (n) => used.push(n)), null);
  assert.deepEqual(used, ["crowdcode-lora-r0001"]);
  // A round that fails the gate: never used, said so.
  verdict = "rejected";
  const r2 = run({ conv: "c2" });
  l.noteTask(r2, { candidateKept: keep(stateDir, r2) });
  await l.drain();
  assert.ok(notes.some((n) => /round 2 not kept \(it forgot earlier lessons\)/.test(n)));
  assert.equal(await l.beforeTask(async (n) => used.push(n)), null);
  assert.deepEqual(used, ["crowdcode-lora-r0001"]);
  assert.equal(readCandidate(stateDir, r2.payload.run_id).status, "candidate", "not approved: its round was not kept");
  assert.match(l.status(), /round 2 not kept; 1 of 2 round\(s\) kept/);
  // /undo: the reward turns negative (a pair when the task is done again).
  markUndone(stateDir, r2.payload.run_id);
  l.noteUndo(r2.payload.run_id);
  assert.equal(readCandidate(stateDir, r2.payload.run_id).live.reward, -1);
  // Off: no more rounds; a stop aborts the one running.
  await l.set(false);
  const r3 = run({ conv: "c3" });
  l.noteTask(r3, { candidateKept: keep(stateDir, r3) });
  await l.drain();
  assert.equal(seen.length, 2);
});

test("worker: kept without a verify command waits until the person keeps it (the next task), then trains", async () => {
  const stateDir = tmpRoot();
  const seen = [];
  const l = liveLearner({ stateDir, env: {}, sessionId: "s1", train: async (o) => (seen.push(o), 0) });
  await l.set(true);
  const r1 = run({ outcome: "kept-unverified" });
  l.noteTask(r1, { candidateKept: keep(stateDir, r1) });
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(seen.length, 0, "not yet: it may still be undone");
  const r2 = run({ outcome: "rolled-back", conv: "c9" });
  l.noteTask(r2, { candidateKept: keep(stateDir, r2) });
  await l.drain();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].live.lessons.map((x) => [x.run_ids[0], x.weight]), [[r1.payload.run_id, 0.5]]);
});

test("the GPU cap for a live round: the setting, else 85% of what is free (at least 1 GB left); none without an NVIDIA GPU", () => {
  assert.equal(liveGpuLimitGb({ freeMiB: 20480 }), 17);
  assert.equal(liveGpuLimitGb({ freeMiB: 4096 }), 3);
  assert.equal(liveGpuLimitGb({ freeMiB: 20480, setting: 6 }), 6);
  assert.equal(liveGpuLimitGb({ freeMiB: null }), null);
});
