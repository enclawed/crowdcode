#!/usr/bin/env node
// The bug hunters board for the website, and the credits for release notes.
//
//   node scripts/build-leaderboard.mjs [--out DIR] [--issues FILE]
//       reads every issue of enclawed/crowdcode (all states, label bug or
//       from-crowdcode; GITHUB_TOKEN, when set, raises GitHub's rate limit),
//       and writes DIR/leaderboard.json and DIR/leaderboard.html (an HTML
//       fragment in the site's style). DIR defaults to dist/leaderboard.
//       scripts/build-site.mjs makes /crowdcode/bug-hunters from the JSON.
//
//   node scripts/build-leaderboard.mjs --credits VERSION [--issues FILE]
//       the opted-in reporters of the bugs fixed in that release (closed between
//       the previous version's tag and this one's; now, when it is not tagged
//       yet), as Markdown for the release notes.
//
// Only reporters who said yes are listed: "show me on the enclawed.com
// leaderboard: yes" in an issue filed by ccode report, or the ticked box of the
// issue form. A reporter's most recent issue with an answer decides. Points are
// the ones CrowdCode™ shows its user (src/bug-hunt.mjs): +10 filed, +5 for the
// first of a (UTC) day, +50 confirmed, +100 fixed; duplicates +10 only;
// invalid / not-a-bug 0.
// --issues FILE reads a JSON array of issues instead of GitHub (tests, offline).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REPO, pointsFor, rankOf, statusOf } from "../src/bug-hunt.mjs";
import { leaderboardChoice } from "../src/bug-report.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Every issue of the repository (pull requests left out), page by page. */
export async function fetchIssues({ token = process.env.GITHUB_TOKEN ?? null, fetchImpl = globalThis.fetch, repo = REPO, maxPages = 50 } = {}) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await fetchImpl(`https://api.github.com/repos/${repo}/issues?state=all&per_page=100&page=${page}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "crowdcode-leaderboard", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    if (!r.ok) {
      throw new Error(`GitHub answered ${r.status} for page ${page} of ${repo}'s issues${r.status === 403 ? " (rate limit: set GITHUB_TOKEN)" : ""}`);
    }
    const list = await r.json();
    all.push(...list.filter((i) => !i.pull_request));
    if (list.length < 100) {
      break;
    }
  }
  return all;
}

const labelNames = (i) => (i.labels ?? []).map((l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase());
/** An issue that counts: labelled bug or from-crowdcode, not a pull request. */
export const counts = (i) => !i.pull_request && labelNames(i).some((l) => l === "bug" || l === "from-crowdcode");

/** Who said yes: per author, the most recent issue with an answer decides. */
export function optedIn(issues) {
  const latest = new Map();
  for (const i of [...issues].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
    const c = leaderboardChoice(i.body);
    const login = i.user?.login;
    if (login && c !== null) {
      latest.set(login, c);
    }
  }
  return new Set([...latest].filter(([, yes]) => yes).map(([login]) => login));
}

/** The board: opted-in authors with their points, rank and counts, best first. */
export function leaderboardOf(issues, { now = new Date() } = {}) {
  const list = issues.filter(counts);
  const yes = optedIn(list);
  const by = new Map();
  for (const i of [...list].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
    const login = i.user?.login;
    if (!login || !yes.has(login)) {
      continue;
    }
    const h = by.get(login) ?? { login, url: i.user.html_url ?? `https://github.com/${login}`, avatar: i.user.avatar_url ?? null, points: 0, reports: 0, confirmed: 0, fixed: 0, days: new Set() };
    const status = statusOf(i);
    const day = String(i.created_at).slice(0, 10);
    // The day's first report has the bonus (as on the reporter's computer); pointsFor drops it for duplicates and invalid ones.
    const streakBonus = !h.days.has(day);
    h.days.add(day);
    h.points += pointsFor({ status, streakBonus });
    h.reports++;
    h.confirmed += status === "confirmed" || status === "fixed" ? 1 : 0;
    h.fixed += status === "fixed" ? 1 : 0;
    by.set(login, h);
  }
  const hunters = [...by.values()]
    .map(({ days, ...h }) => ({ ...h, rank: rankOf(h.points).rank }))
    .sort((a, b) => b.points - a.points || b.fixed - a.fixed || a.login.localeCompare(b.login));
  return { generated_at: new Date(now).toISOString(), repo: REPO, hunters };
}

/** The board as an HTML fragment in the site's style (cc-prose, cc-table). */
export function leaderboardHtml(board) {
  if (!board?.hunters?.length) {
    return `<div class="cc-prose"><p><strong>Be the first.</strong> No bug hunter is on the board yet. Found a bug in CrowdCode&trade;? Run <code>ccode report</code> (or <code>/report</code> in a session), say yes to the board, and your GitHub name goes here.</p></div>`;
  }
  const rows = board.hunters
    .map((h, i) => `<tr><td>${i + 1}</td><td><a href="${esc(h.url)}">${esc(h.login)}</a></td><td>${esc(h.rank)}</td><td>${h.points}</td><td>${h.reports}</td><td>${h.confirmed}</td><td>${h.fixed}</td></tr>`)
    .join("\n");
  return `<table class="cc-table cc-board">
<thead><tr><th>#</th><th>Hunter</th><th>Rank</th><th>Points</th><th>Reports</th><th>Confirmed</th><th>Fixed</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<p class="cc-dl-note">Updated ${esc(String(board.generated_at).slice(0, 10))}. Points: +10 a report, +5 for the first of a day, +50 confirmed, +100 fixed.</p>`;
}

/** The opted-in reporters of the bugs fixed between `from` (exclusive) and `to` (inclusive). */
export function creditsOf(issues, { from = new Date(0), to = new Date() } = {}) {
  const list = issues.filter(counts);
  const yes = optedIn(list);
  const by = new Map();
  for (const i of list) {
    const closed = Date.parse(i.closed_at ?? "");
    if (!Number.isFinite(closed) || closed <= new Date(from).getTime() || closed > new Date(to).getTime() || statusOf(i) !== "fixed") {
      continue;
    }
    const login = i.user?.login;
    if (!login || !yes.has(login)) {
      continue;
    }
    by.set(login, [...(by.get(login) ?? []), i.number].sort((a, b) => a - b));
  }
  return [...by].map(([login, numbers]) => ({ login, issues: numbers })).sort((a, b) => b.issues.length - a.issues.length || a.login.localeCompare(b.login));
}

/** The credits as a release-notes paragraph. */
export function creditsMarkdown(version, credits) {
  if (!credits.length) {
    return `No opted-in bug hunter had a fix in ${version}.`;
  }
  const who = credits.map((c) => `@${c.login} (${c.issues.map((n) => `#${n}`).join(", ")})`);
  return `**Bug hunters:** thank you to ${who.join(", ")} for the bugs fixed in ${version}.`;
}

const semver = (v) => String(v).replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
const older = (a, b) => {
  const x = semver(a);
  const y = semver(b);
  for (let k = 0; k < 3; k++) {
    if (x[k] !== y[k]) {
      return x[k] < y[k];
    }
  }
  return false;
};

/** The window of a release from this repository's tags: the previous version's tag date to this one's (now, untagged). */
export function releaseWindow(version, { git = (args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) } = {}) {
  const dateOf = (tag) => {
    try {
      return new Date(git(["log", "-1", "--format=%cI", `refs/tags/${tag}`]).trim());
    } catch {
      return null;
    }
  };
  let tags = [];
  try {
    tags = git(["tag", "--list", "v*"]).split("\n").map((t) => t.trim()).filter(Boolean);
  } catch {
    tags = [];
  }
  const previous = tags.filter((t) => older(t, version)).sort((a, b) => (older(a, b) ? 1 : -1))[0] ?? null;
  return { previous, from: previous ? (dateOf(previous) ?? new Date(0)) : new Date(0), to: dateOf(`v${String(version).replace(/^v/, "")}`) ?? new Date() };
}

async function main(argv) {
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const issues = opt("--issues") ? JSON.parse(fs.readFileSync(opt("--issues"), "utf8")) : await fetchIssues();
  const version = opt("--credits");
  if (version) {
    const w = releaseWindow(version);
    process.stdout.write(`${creditsMarkdown(version, creditsOf(issues, w))}\n`);
    process.stderr.write(`(issues closed after ${w.previous ?? "the start"} ${w.from.toISOString()} up to ${w.to.toISOString()})\n`);
    return 0;
  }
  const out = path.resolve(opt("--out") ?? path.join(ROOT, "dist", "leaderboard"));
  const board = leaderboardOf(issues);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "leaderboard.json"), `${JSON.stringify(board, null, 2)}\n`);
  fs.writeFileSync(path.join(out, "leaderboard.html"), `${leaderboardHtml(board)}\n`);
  process.stdout.write(`bug hunters board: ${board.hunters.length} hunter(s) from ${issues.length} issue(s) -> ${out}/leaderboard.{json,html}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`build-leaderboard: ${err.message}\n`);
      process.exit(1);
    },
  );
}
