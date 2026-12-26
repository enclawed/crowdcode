// Bug reports and the bug hunt: what a report collects and redacts, its issue body, the
// prefilled link's length, gh (mocked), the private security route, points, ranks, badges
// and streaks (injected clock), the status sync (mocked GitHub), celebrations without a
// terminal or colors, the public board and the release credits. No network.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpRoot } from "./helpers.mjs";
import { URL_LIMIT, collect, fileReport, hasDesktop, issueNumberOf, leaderboardChoice, linesToDrop, loadDlp, loadLastServerError, markdownOf, prefilledUrl, redactor, saveLastServerError, send, serverOfError } from "../src/bug-report.mjs";
import { RANKS, celebrate, dayOf, emptyHunt, framesOf, loadHunt, oneLine, pointsFor, rankOf, recordFiled, saveHunt, statsText, statusOf, streakOf, summaryOf, syncHunt } from "../src/bug-hunt.mjs";
import { creditsMarkdown, creditsOf, leaderboardHtml, leaderboardOf } from "../scripts/build-leaderboard.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "crowdcode.mjs");
const HOME = path.join(path.sep, "home", "alice");
const FAKE_KEY = `ghp_${"abcdefghijklmnopqrstuvwxyz0123456789".slice(0, 36)}`;
const VERSIONS = { crowdcode: "9.9.9", enclawed: "2.0.99", node: "22.0.0", vllm: "0.11.0", os: "Linux 6.8 (arm64)" };

async function sample(extra = {}) {
  const root = tmpRoot();
  const log = path.join(root, "server.log");
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i} at ${HOME}/models on box1.lab.example user alice`);
  lines.push(`token ${FAKE_KEY}`);
  fs.writeFileSync(log, `${lines.join("\n")}\n`);
  const dlp = await loadDlp();
  const red = redactor({ home: HOME, user: "alice", hosts: ["box1.lab.example", "box1"], dlp });
  const report = await collect({ kind: "bug", what: `it hangs in ${HOME}/proj on box1`, expected: "it answers", error: new Error(`EACCES ${HOME}/.cache`), logFile: log, versions: VERSIONS, gpu: "NVIDIA GB10 (128 GB unified memory, shared with the processor)", servers: [], redact: red, ...extra });
  return { report, dlp, root };
}

test("bug report: collected and redacted (home, user, host, keys by Enclawed's DLP); never more than 40 log lines", async (t) => {
  const { report, dlp } = await sample();
  const all = JSON.stringify(report);
  assert.doesNotMatch(all, new RegExp(HOME.replace(/[/\\]/g, "\\$&")), "the home directory is ~");
  assert.doesNotMatch(all, /alice/, "the user name is <user>");
  assert.doesNotMatch(all, /box1/, "the computer's names are <host>");
  assert.match(report.what, /it hangs in ~\/proj on <host>/);
  assert.match(report.error, /EACCES ~\/\.cache/);
  assert.equal(report.logs.length, 40);
  assert.match(report.logs[0], /at ~\/models on <host> user <user>/);
  if (dlp) {
    assert.ok(!all.includes(FAKE_KEY), "Enclawed's DLP removed the key");
  } else {
    t.diagnostic("Enclawed's framework has no dlpRedact here: the key assertion is skipped");
  }
  assert.deepEqual(report.labels, ["bug", "from-crowdcode", "dgx-spark"], "a GB10 adds the dgx-spark label");
  assert.equal(report.environment.vllm, "0.11.0");
  // The default redactor knows this computer's home and user.
  const red = redactor({ dlp: null });
  assert.equal(red(`${os.homedir()}${path.sep}x`), `~${path.sep}x`);
});

test("bug report: the enclawed-question kind says what Enclawed asked, why and its codes (no file contents)", async () => {
  const req = { tool: "shell_exec", effect: { summary: "run: rm -rf build", content: "SECRET FILE BODY" }, reason: "runs code Enclawed can't check", codes: ["E12", "E7"], remember: null, rememberNot: "reads what another part wrote" };
  const r = await collect({ kind: "enclawed-question", req, versions: VERSIONS, gpu: "none", servers: [], dlp: null });
  const body = markdownOf(r);
  assert.match(r.title, /Enclawed asked when it should not have \(shell_exec\)/);
  assert.match(body, /Enclawed asked before: run: rm -rf build/);
  assert.match(body, /Codes: E12, E7/);
  assert.doesNotMatch(body, /SECRET FILE BODY/);
});

test("bug report: the issue body has the template's fixed sections, in order, and the leaderboard line", async () => {
  const { report } = await sample();
  report.leaderboard = true;
  const body = markdownOf(report);
  const heads = [...body.matchAll(/^### (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(heads, ["What happened", "Expected", "Environment", "Logs (redacted)", "Leaderboard"]);
  assert.match(body, /^show me on the enclawed\.com leaderboard: yes$/m);
  assert.match(body, /^- CrowdCode: 9\.9\.9$/m);
  assert.match(body, /^- GPU: NVIDIA GB10/m);
  assert.match(body, /```text\n[\s\S]*line 49/);
  assert.equal(leaderboardChoice(body), true);
  report.leaderboard = false;
  assert.equal(leaderboardChoice(markdownOf(report)), false);
  assert.equal(leaderboardChoice("### Leaderboard\n\n- [X] Show me on the enclawed.com leaderboard"), true, "the issue form's ticked box");
  assert.equal(leaderboardChoice("- [ ] Show me on the enclawed.com leaderboard"), false);
  assert.equal(leaderboardChoice("nothing"), null);
});

test("bug report: the prefilled link stays under ~7500 characters (log lines cut first, with a note)", async () => {
  const { report } = await sample();
  report.logs = Array.from({ length: 400 }, (_, i) => `log line ${i} ${"x".repeat(60)}`);
  const url = prefilledUrl(report);
  assert.ok(url.length <= URL_LIMIT, `${url.length} characters`);
  assert.ok(url.startsWith("https://github.com/enclawed/crowdcode/issues/new?"));
  const body = new URL(url).searchParams.get("body");
  assert.match(body, /earlier log line\(s\) cut to fit the link/);
  assert.match(body, /log line 399/, "the newest lines are kept");
  assert.equal(new URL(url).searchParams.get("labels"), "bug,from-crowdcode,dgx-spark");
  report.what = "y".repeat(20_000);
  assert.ok(prefilledUrl(report).length <= URL_LIMIT, "a very long description is shortened too");
});

/** A mocked gh: answers by script, records each call. */
function mockGh(script) {
  const calls = [];
  const runImpl = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const r = script(args, calls);
    return { ok: r.code === 0, code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { calls, runImpl };
}

test("bug report: gh files the issue (with labels), and the issue's address comes back", async () => {
  const { report } = await sample();
  let body = null;
  const gh = mockGh((args) => {
    if (args[0] === "auth") {
      return { code: 0 };
    }
    body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
    return { code: 0, stdout: "https://github.com/enclawed/crowdcode/issues/42\n" };
  });
  const said = [];
  const r = await send(report, { env: {}, say: (t) => said.push(t), runImpl: gh.runImpl, open: async () => assert.fail("no browser on the gh path") });
  assert.deepEqual(r, { via: "gh", url: "https://github.com/enclawed/crowdcode/issues/42", number: 42, opened: false });
  const create = gh.calls[1];
  assert.deepEqual(create.slice(1, 5), ["issue", "create", "--repo", "enclawed/crowdcode"]);
  assert.equal(create[create.indexOf("--label") + 1], "bug,from-crowdcode,dgx-spark");
  assert.equal(create[create.indexOf("--title") + 1], report.title);
  assert.equal(body, markdownOf(report), "the body file is the shown report");
});

test("bug report: labels that do not exist yet: gh is tried again without them", async () => {
  const { report } = await sample();
  const gh = mockGh((args) => (args[0] === "auth" ? { code: 0 } : args.includes("--label") ? { code: 1, stderr: "could not add label: 'from-crowdcode' not found" } : { code: 0, stdout: "https://github.com/enclawed/crowdcode/issues/7" }));
  const r = await send(report, { env: {}, say: () => {}, runImpl: gh.runImpl });
  assert.equal(r.number, 7);
  assert.equal(gh.calls.length, 3);
  assert.ok(!gh.calls[2].includes("--label"));
});

test("bug report: no gh, or not signed in: the prefilled link, printed (clickable on a terminal), opened only where a browser can", async () => {
  const { report } = await sample();
  for (const missing of [{ code: "ENOENT" }, { code: 1, stderr: "You are not logged into any GitHub hosts" }]) {
    const gh = mockGh(() => missing);
    const said = [];
    let opened = null;
    const r = await send(report, { env: { DISPLAY: ":0" }, tty: true, say: (t) => said.push(t), runImpl: gh.runImpl, open: async (u) => ((opened = u), true) });
    assert.equal(r.via, "link");
    assert.equal(gh.calls.length, 1, "only gh auth status ran");
    assert.ok(said.includes(r.url), "the plain address is printed");
    assert.ok(said.some((l) => l.includes(`\u001b]8;;${r.url}\u001b\\`)), "and an OSC 8 link");
    assert.equal(opened, r.url);
  }
  // Over SSH (no desktop): printed, nothing opened.
  let tried = false;
  const r = await send(report, { env: { SSH_CONNECTION: "1 2 3 4" }, tty: false, say: () => {}, runImpl: mockGh(() => ({ code: 1 })).runImpl, open: async () => (tried = true) });
  assert.equal(r.opened, false);
  assert.equal(tried, false);
  assert.equal(hasDesktop({ env: { SSH_CONNECTION: "x" }, platform: "linux" }), false);
});

test("bug report: security goes privately by email to security@enclawed.com, never to gh or a public link", async () => {
  const { report } = await sample({ kind: "security" });
  assert.deepEqual(report.labels, []);
  const said = [];
  let opened = null;
  const r = await send(report, { env: { DISPLAY: ":0" }, say: (t) => said.push(t), runImpl: async () => assert.fail("gh is never run for a security report"), open: async (u) => ((opened = u), true) });
  assert.equal(r.via, "email");
  assert.match(opened, /^mailto:security@enclawed\.com\?subject=/);
  assert.ok(!/github\.com/.test(opened));
  assert.ok(said.some((l) => l.includes("security@enclawed.com")), "the address is printed");
});

test("bug report: the whole flow: asked about the board once, shown, edited, filed, scored, saved 0600", async () => {
  const root = tmpRoot();
  const stateDir = path.join(root, "state");
  const { report } = await sample();
  const answers = ["y", "t", "Model hangs on start", "l", "1-38", "", "unused"];
  const asked = [];
  const said = [];
  const gh = mockGh((args) => (args[0] === "auth" ? { code: 0 } : { code: 0, stdout: "https://github.com/enclawed/crowdcode/issues/101" }));
  const now = new Date(2026, 11, 10, 2, 30); // 2:30 am local: Night Owl
  const r = await fileReport({ report, stateDir, env: {}, now, runImpl: gh.runImpl }, { ask: async (p) => (asked.push(p), answers.shift()), say: (t) => said.push(t) });
  assert.equal(r.sent, true);
  assert.match(asked[0], /Show your GitHub name on the enclawed\.com bug hunters board\? \[y\/N\]/);
  assert.ok(said.some((t) => t.includes("Everything in it:")), "the report is shown in full before it is sent");
  assert.equal(report.title, "Model hangs on start");
  assert.equal(report.logs.length, 2, "38 log lines dropped");
  assert.equal(report.leaderboard, true);
  const h = loadHunt(stateDir);
  assert.equal(h.leaderboard, true);
  assert.equal(h.reports[0].number, 101);
  const s = summaryOf(h, now);
  assert.equal(s.points, 15);
  assert.deepEqual(s.badges.map((b) => b.id), ["first-report", "night-owl"]);
  assert.ok(said.some((t) => /\+15 points · Scout · 1-day streak · 35 to Tracker/.test(t)));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(stateDir, "bug-hunt.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  }
  const saved = JSON.parse(fs.readFileSync(r.file, "utf8"));
  assert.equal(saved.issue.number, 101);
  // A second report: the board is not asked about again; cancelling sends nothing.
  const asked2 = [];
  const r2 = await fileReport({ report: (await sample()).report, stateDir, env: {}, now, runImpl: async () => assert.fail("cancelled: nothing runs") }, { ask: async (p) => (asked2.push(p), "c"), say: () => {} });
  assert.equal(r2.sent, false);
  assert.ok(!asked2.some((p) => /bug hunters board/.test(p)));
});

test("bug report: issue numbers from addresses, line ranges to drop, the server named in an error", () => {
  assert.equal(issueNumberOf("https://github.com/enclawed/crowdcode/issues/12"), 12);
  assert.equal(issueNumberOf("#9"), 9);
  assert.equal(issueNumberOf("https://github.com/other/repo/issues/12"), null);
  assert.deepEqual([...linesToDrop("1,3-4, 9", 5)], [0, 2, 3]);
  assert.equal(linesToDrop("all", 3).size, 3);
  assert.deepEqual(serverOfError("server coder (Qwen) stopped while starting", [{ name: "coder", engine: "vllm" }]), { name: "coder", engine: "vllm" });
  const root = tmpRoot();
  saveLastServerError(root, { message: `server coder (Qwen) stopped while starting. Last lines of ${path.join(root, "coder.log")}:\nboom` });
  assert.equal(loadLastServerError(root).log, path.join(root, "coder.log"));
});

// ─── The bug hunt ───────────────────────────────────────────────────────

test("bug hunt: points per status, ranks at their thresholds", () => {
  assert.equal(pointsFor({ status: "open" }), 10);
  assert.equal(pointsFor({ status: "open", streakBonus: true }), 15);
  assert.equal(pointsFor({ status: "confirmed" }), 60);
  assert.equal(pointsFor({ status: "fixed", streakBonus: true }), 165);
  assert.equal(pointsFor({ status: "duplicate", streakBonus: true }), 10, "a duplicate keeps the +10 only");
  assert.equal(pointsFor({ status: "invalid", streakBonus: true }), 0, "not a bug: 0, no penalty");
  assert.deepEqual(RANKS.map((r) => [r.name, r.at]), [["Scout", 0], ["Tracker", 50], ["Hunter", 150], ["Ranger", 400], ["Sentinel", 1000], ["Legend", 2500]]);
  assert.equal(rankOf(49).rank, "Scout");
  assert.equal(rankOf(50).rank, "Tracker");
  assert.equal(rankOf(2500).rank, "Legend");
  assert.equal(rankOf(2500).next, null);
});

test("bug hunt: statuses from GitHub's issue JSON", () => {
  assert.equal(statusOf({ state: "open", labels: [] }), "open");
  assert.equal(statusOf({ state: "open", labels: [{ name: "confirmed" }] }), "confirmed");
  assert.equal(statusOf({ state: "open", labels: [{ name: "bug-confirmed" }] }), "confirmed");
  assert.equal(statusOf({ state: "closed", state_reason: "completed", labels: [{ name: "confirmed" }] }), "fixed");
  assert.equal(statusOf({ state: "open", labels: ["released"] }), "fixed");
  assert.equal(statusOf({ state: "closed", state_reason: "not_planned", labels: [] }), "closed");
  assert.equal(statusOf({ state: "closed", state_reason: "duplicate", labels: [] }), "duplicate");
  assert.equal(statusOf({ state: "closed", state_reason: "completed", labels: [{ name: "invalid" }] }), "invalid");
});

test("bug hunt: streaks, the day's bonus, and badges (injected clock)", () => {
  const h = emptyHunt();
  const at = (d, hr = 14) => new Date(2026, 11, d, hr, 0);
  const n1 = recordFiled(h, { number: 1, title: "a", now: at(1) });
  assert.equal(n1.gained, 15);
  assert.deepEqual(n1.badges.map((b) => b.id), ["first-report"]);
  assert.equal(recordFiled(h, { number: 2, title: "b", now: at(1, 15) }).gained, 10, "the day's second report: no bonus");
  recordFiled(h, { number: 3, now: at(2) });
  const n4 = recordFiled(h, { number: 4, now: at(3) });
  assert.deepEqual(n4.badges.map((b) => b.id), ["streak-3"]);
  assert.equal(recordFiled(h, { number: 4, now: at(3) }).duplicate, true, "the same issue counts once");
  assert.equal(summaryOf(h, at(3)).streak, 3);
  assert.equal(summaryOf(h, at(4)).streak, 3, "yesterday's report keeps the streak");
  assert.equal(summaryOf(h, at(5)).streak, 0, "a day without one ends it");
  for (let d = 4; d <= 7; d++) {
    recordFiled(h, { number: 10 + d, now: at(d) });
  }
  const s = summaryOf(h, at(7));
  assert.equal(s.longest, 7);
  assert.ok(s.badges.some((b) => b.id === "streak-7"));
  assert.ok(!s.badges.some((b) => b.id === "night-owl"));
  assert.equal(s.points, 7 * 15 + 10, "one bonus a day, seven days");
  assert.equal(s.rank, "Tracker");
  assert.equal(oneLine(s, 10), "+10 points · Tracker · 7-day streak · 35 to Hunter");
  // Confirmed on a GB10, five fixed, ten reports.
  h.reports.push({ number: 99, gb10: true, day: dayOf(at(7)), status: "confirmed", streak_bonus: false });
  h.reports.push({ number: 100, day: dayOf(at(7)), status: "open", streak_bonus: false });
  for (const r of h.reports.slice(0, 5)) {
    r.status = "fixed";
  }
  const ids = summaryOf(h, at(7)).badges.map((b) => b.id);
  for (const id of ["first-confirmed", "spark-tamer", "ten-reports", "squasher"]) {
    assert.ok(ids.includes(id), id);
  }
  assert.deepEqual(streakOf([], at(1)), { current: 0, longest: 0 });
  assert.match(statsText(h, at(7)), /Bug hunter: \w+, \d+ points[\s\S]*#1 +fixed/);
});

test("bug hunt: the status sync reads GitHub (mocked): confirmed, fixed, duplicate; at most every 6 hours; a rate limit stops quietly", async () => {
  const stateDir = tmpRoot();
  const h = emptyHunt();
  const t0 = new Date(2026, 11, 1, 12);
  for (const n of [1, 2, 3, 4]) {
    recordFiled(h, { number: n, title: `bug ${n}`, gb10: n === 1, now: t0 });
  }
  saveHunt(stateDir, h);
  const issues = {
    1: { state: "open", labels: [{ name: "confirmed" }] },
    2: { state: "closed", state_reason: "completed", labels: [] },
    3: { state: "closed", state_reason: "not_planned", labels: [{ name: "duplicate" }] },
    4: { state: "open", labels: [] },
  };
  const asked = [];
  const get = async (url) => {
    asked.push(url);
    const n = Number(url.split("/").pop());
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(issues[n])) };
  };
  const t1 = new Date(t0.getTime() + 60_000);
  const r = await syncHunt({ stateDir, get, now: t1 });
  assert.equal(r.synced, true);
  assert.equal(asked[0], "https://api.github.com/repos/enclawed/crowdcode/issues/1");
  assert.deepEqual(r.changed.map((c) => [c.number, c.to]), [[1, "confirmed"], [2, "fixed"], [3, "duplicate"]]);
  assert.equal(r.news.gained, 50 + 150, "+50 confirmed, +150 fixed (confirmed and fixed)");
  assert.equal(r.news.rankUp, "Hunter", "45 points before, 245 after");
  assert.ok(r.news.badges.some((b) => b.id === "spark-tamer"));
  // Within 6 hours: nothing is asked.
  asked.length = 0;
  assert.equal((await syncHunt({ stateDir, get, now: new Date(t1.getTime() + 3600_000) })).synced, false);
  assert.equal(asked.length, 0);
  // After 6 hours: only the open ones; a 403 stops at once, silently.
  const limited = await syncHunt({ stateDir, get: async (u) => (asked.push(u), { status: 403, headers: {}, body: Buffer.from("{}") }), now: new Date(t1.getTime() + 7 * 3600_000) });
  assert.equal(limited.rateLimited, true);
  assert.deepEqual(asked, ["https://api.github.com/repos/enclawed/crowdcode/issues/1"], "fixed and duplicate are final; the first 403 stops");
  // Offline: nothing breaks.
  const off = await syncHunt({ stateDir, get: async () => Promise.reject(new Error("ENOTFOUND")), force: true });
  assert.equal(off.changed.length, 0);
});

/** A stream that records what is written. */
const sink = (isTTY) => {
  const out = { isTTY, text: "", write: (s) => ((out.text += s), true) };
  return out;
};

test("bug hunt: celebrations: frames on a terminal (at most 1.5 s, skippable), one plain line without one, no colors with NO_COLOR", async () => {
  const plain = sink(false);
  let slept = 0;
  await celebrate(["filed #1", "+10 points · Scout · 1-day streak · 40 to Tracker"], { out: plain, env: {}, sleep: async (ms) => (slept += ms) });
  assert.equal(plain.text, "  * filed #1\n    +10 points · Scout · 1-day streak · 40 to Tracker\n");
  assert.equal(slept, 0, "no animation without a terminal");
  const noColor = sink(true);
  await celebrate(["filed #1"], { out: noColor, env: { NO_COLOR: "1" }, sleep: async (ms) => (slept += ms) });
  assert.match(noColor.text, /\r\u001b\[2K/, "frames on a terminal");
  assert.doesNotMatch(noColor.text, /\u001b\[[\d;]*m/, "no color codes");
  assert.ok(slept > 0 && slept <= 1500, `${slept} ms`);
  const colored = sink(true);
  slept = 0;
  await celebrate(["fixed"], { out: colored, kind: "fixed", env: {}, sleep: async (ms) => (slept += ms) });
  assert.match(colored.text, /\u001b\[38;2;143;179;224m/, "the Enclawed light blue");
  assert.ok(slept <= 1500);
  // A key skips it.
  const { EventEmitter } = await import("node:events");
  const input = new EventEmitter();
  let frames = 0;
  const skipped = sink(true);
  await celebrate(["x"], { out: skipped, input, env: {}, sleep: async () => (++frames === 2 ? input.emit("data", "q") : null) });
  assert.equal(frames, 2);
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(framesOf("filed").length * 150 <= 1500, true);
  const dumb = sink(true);
  await celebrate(["y"], { out: dumb, env: { TERM: "dumb" } });
  assert.equal(dumb.text, "  * y\n");
});

// ─── The board and the credits ──────────────────────────────────────────

const issue = (number, login, { labels = ["bug", "from-crowdcode"], state = "open", reason = null, created = "2026-12-01T10:00:00Z", closed = null, yes = true, body = null } = {}) => ({
  number,
  user: { login, html_url: `https://github.com/${login}` },
  labels: labels.map((name) => ({ name })),
  state,
  state_reason: reason,
  created_at: created,
  closed_at: closed,
  body: body ?? `### What happened\n\nx\n\n### Leaderboard\n\nshow me on the enclawed.com leaderboard: ${yes ? "yes" : "no"}\n`,
});

test("leaderboard: points per opted-in author, best first; an author's latest answer decides; pull requests and other issues left out", () => {
  const issues = [
    issue(1, "ana", { created: "2026-12-01T10:00:00Z" }),
    issue(2, "ana", { created: "2026-12-01T11:00:00Z", labels: ["bug", "confirmed"] }),
    issue(3, "ana", { created: "2026-12-02T09:00:00Z", state: "closed", reason: "completed", closed: "2026-12-05T00:00:00Z" }),
    issue(4, "bo", { yes: false }),
    issue(5, "cy", { yes: true, created: "2026-11-01T00:00:00Z" }),
    issue(6, "cy", { yes: false, created: "2026-12-03T00:00:00Z" }),
    issue(7, "di", { body: "### Leaderboard\n\n- [x] Show me on the enclawed.com leaderboard" }),
    issue(8, "di", { labels: ["question"] }),
    { ...issue(9, "di"), pull_request: {} },
    issue(10, "ed", { labels: ["from-crowdcode", "invalid"] }),
  ];
  const board = leaderboardOf(issues, { now: new Date("2026-12-10T00:00:00Z") });
  assert.deepEqual(
    board.hunters.map((h) => [h.login, h.points, h.rank, h.reports, h.confirmed, h.fixed]),
    [
      ["ana", 15 + 60 + 165, "Hunter", 3, 2, 1],
      ["di", 15, "Scout", 1, 0, 0],
      ["ed", 0, "Scout", 1, 0, 0],
    ],
    "bo said no; cy's latest answer is no; di's question issue and pull request do not count; ed's invalid report is 0",
  );
  const html = leaderboardHtml(board);
  assert.match(html, /<table class="cc-table cc-board">/);
  assert.match(html, /<a href="https:\/\/github\.com\/ana">ana<\/a><\/td><td>Hunter<\/td><td>240<\/td>/);
  assert.match(leaderboardHtml({ hunters: [] }), /Be the first/);
  assert.doesNotMatch(leaderboardHtml({ generated_at: "x", hunters: [{ login: "<script>", url: "https://github.com/x", rank: "Scout", points: 1, reports: 1, confirmed: 0, fixed: 0 }] }), /<script>/, "names are escaped");
});

test("credits: opted-in reporters of the bugs fixed in a release (closed between the previous tag and this one)", () => {
  const issues = [
    issue(1, "ana", { state: "closed", reason: "completed", closed: "2026-12-05T00:00:00Z" }),
    issue(2, "ana", { state: "closed", reason: "completed", closed: "2026-12-06T00:00:00Z" }),
    issue(3, "bo", { state: "closed", reason: "completed", closed: "2026-12-05T00:00:00Z", yes: false }),
    issue(4, "cy", { state: "closed", reason: "completed", closed: "2026-11-01T00:00:00Z" }),
    issue(5, "di", { state: "closed", reason: "not_planned", closed: "2026-12-05T00:00:00Z" }),
    issue(6, "ed", { state: "open", labels: ["bug", "fixed"], closed: "2026-12-05T00:00:00Z" }),
  ];
  const credits = creditsOf(issues, { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-10T00:00:00Z") });
  assert.deepEqual(credits, [
    { login: "ana", issues: [1, 2] },
    { login: "ed", issues: [6] },
  ]);
  assert.equal(creditsMarkdown("1.0.13", credits), "**Bug hunters:** thank you to @ana (#1, #2), @ed (#6) for the bugs fixed in 1.0.13.");
  assert.match(creditsMarkdown("1.0.13", []), /No opted-in bug hunter/);
});

// ─── The commands ───────────────────────────────────────────────────────

test("ccode report and ccode bugs: stats on a new computer; --last-server-error with none recorded", () => {
  const root = tmpRoot();
  const env = { ...process.env, CROWDCODE_STATE_DIR: path.join(root, "s"), CROWDCODE_CONFIG_DIR: path.join(root, "c"), CROWDCODE_NO_OPEN: "1", CROWDCODE_GH: path.join(root, "no-gh") };
  const stats = spawnSync(process.execPath, [BIN, "report", "--stats"], { env, encoding: "utf8" });
  assert.equal(stats.status, 0, stats.stderr);
  assert.match(stats.stdout, /Bug hunter: Scout, 0 points[\s\S]*No reports yet/);
  const none = spawnSync(process.execPath, [BIN, "report", "--last-server-error"], { env, encoding: "utf8", input: "" });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no model server failure is recorded/);
});

test("ccode report: answers from the input, shown in full, filed with gh (a stand-in), scored", { skip: process.platform === "win32" && "a shell-script stand-in for gh" }, () => {
  const root = tmpRoot();
  const log = path.join(root, "gh.log");
  const gh = path.join(root, "gh");
  fs.writeFileSync(gh, `#!/bin/sh\necho "$@" >> "${log}"\nif [ "$1" = auth ]; then exit 0; fi\necho https://github.com/enclawed/crowdcode/issues/5\n`, { mode: 0o755 });
  const env = { ...process.env, CROWDCODE_STATE_DIR: path.join(root, "s"), CROWDCODE_CONFIG_DIR: path.join(root, "c"), CROWDCODE_NO_OPEN: "1", CROWDCODE_GH: gh, NO_COLOR: "1" };
  const r = spawnSync(process.execPath, [BIN, "report", "the", "model", "hangs"], { env, encoding: "utf8", input: "it answers\nn\n\n" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /### What happened\n\nthe model hangs/);
  assert.match(r.stdout, /show me on the enclawed\.com leaderboard: no/);
  assert.match(r.stdout, /filed #5: https:\/\/github\.com\/enclawed\/crowdcode\/issues\/5/);
  assert.match(r.stdout, /\+15 points · Scout · 1-day streak · 35 to Tracker/);
  assert.match(fs.readFileSync(log, "utf8"), /issue create --repo enclawed\/crowdcode --title the model hangs --body-file \S+ --label bug,from-crowdcode/);
  const bugs = spawnSync(process.execPath, [BIN, "bugs"], { env, encoding: "utf8" });
  assert.match(bugs.stdout, /#5 +open +15 pts +the model hangs/);
});
