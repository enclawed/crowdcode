// The bug hunt: points, ranks, streaks and badges for the bugs a person reports
// (bug-report.mjs files them as GitHub issues on enclawed/crowdcode).
//
// Everything is derived from the reports this computer filed, kept in
// <state>/bug-hunt.json (0600): each report's issue number, when it was filed,
// and its status on GitHub. Points are recomputed from that list every time, so
// they never drift:
//
//   filed                          +10
//   first report of a (local) day   +5  (the streak bonus)
//   labelled "confirmed"           +50  (a fixed bug counts as confirmed too)
//   fixed (closed as completed, or
//   labelled "fixed"/"released")  +100
//   "duplicate"                    the +10 only
//   "invalid" / "not-a-bug"        0 for that issue (no penalty)
//
// The status of each issue comes from GitHub's public API (unauthenticated, at
// most once every 6 hours, in the background; a rate limit is skipped silently).
// scripts/build-leaderboard.mjs computes the same points for the public board.

import fs from "node:fs";
import path from "node:path";
import { BRAND_RGB } from "./brand.mjs";
import { ensurePrivateDir } from "./state.mjs";

export const REPO = "enclawed/crowdcode";
export const SYNC_EVERY_MS = 6 * 3600 * 1000;

export const POINTS = Object.freeze({ filed: 10, streak: 5, confirmed: 50, fixed: 100 });

export const RANKS = Object.freeze([
  { name: "Scout", at: 0 },
  { name: "Tracker", at: 50 },
  { name: "Hunter", at: 150 },
  { name: "Ranger", at: 400 },
  { name: "Sentinel", at: 1000 },
  { name: "Legend", at: 2500 },
]);

export const BADGES = Object.freeze([
  { id: "first-report", name: "First Report", what: "filed your first bug report" },
  { id: "first-confirmed", name: "First Confirmed", what: "a report of yours was confirmed" },
  { id: "spark-tamer", name: "Spark Tamer", what: "a confirmed bug on a DGX Spark (GB10)" },
  { id: "night-owl", name: "Night Owl", what: "filed a report between midnight and 5 am" },
  { id: "streak-3", name: "Streak 3", what: "reports on 3 days in a row" },
  { id: "streak-7", name: "Streak 7", what: "reports on 7 days in a row" },
  { id: "ten-reports", name: "Ten Reports", what: "filed 10 reports" },
  { id: "squasher", name: "Squasher", what: "5 of your reports fixed" },
]);

// ─── Status of an issue ─────────────────────────────────────────────────

/**
 * What became of an issue, from GitHub's issue JSON: "invalid", "duplicate", "fixed",
 * "confirmed", "closed" (closed, not as completed) or "open".
 */
export function statusOf(issue) {
  const labels = new Set((issue?.labels ?? []).map((l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase()));
  const closed = issue?.state === "closed";
  if (labels.has("invalid") || labels.has("not-a-bug") || labels.has("not a bug")) {
    return "invalid";
  }
  if (labels.has("duplicate") || (closed && issue?.state_reason === "duplicate")) {
    return "duplicate";
  }
  if (labels.has("fixed") || labels.has("released") || (closed && issue?.state_reason === "completed")) {
    return "fixed";
  }
  if (labels.has("confirmed") || labels.has("bug-confirmed")) {
    return "confirmed";
  }
  return closed ? "closed" : "open";
}

/** Points one report earns: its status, and whether it had the day's streak bonus. */
export function pointsFor({ status = "open", streakBonus = false } = {}) {
  if (status === "invalid") {
    return 0;
  }
  if (status === "duplicate") {
    return POINTS.filed;
  }
  let p = POINTS.filed + (streakBonus ? POINTS.streak : 0);
  if (status === "confirmed" || status === "fixed") {
    p += POINTS.confirmed;
  }
  if (status === "fixed") {
    p += POINTS.fixed;
  }
  return p;
}

/** The rank for a number of points, and the next one (null at Legend). */
export function rankOf(points) {
  let i = 0;
  while (i + 1 < RANKS.length && points >= RANKS[i + 1].at) {
    i++;
  }
  return { rank: RANKS[i].name, next: RANKS[i + 1] ?? null, from: RANKS[i].at };
}

// ─── Days and streaks (local time) ──────────────────────────────────────

/** A date's local day, "YYYY-MM-DD". */
export function dayOf(d) {
  const t = new Date(d);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}

const dayNumber = (day) => {
  const [y, m, d] = day.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
};

/** { current, longest }: days in a row with a report; current counts if the last one was today or yesterday. */
export function streakOf(days, now = new Date()) {
  const nums = [...new Set(days)].map(dayNumber).sort((a, b) => a - b);
  let longest = 0;
  let run = 0;
  for (let i = 0; i < nums.length; i++) {
    run = i > 0 && nums[i] === nums[i - 1] + 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
  }
  const today = dayNumber(dayOf(now));
  const last = nums.at(-1);
  const current = last !== undefined && today - last <= 1 ? run : 0;
  return { current, longest };
}

// ─── The state file ─────────────────────────────────────────────────────

export const huntFile = (stateDir) => path.join(stateDir, "bug-hunt.json");

export function emptyHunt() {
  return { version: 1, leaderboard: null, reports: [], last_sync: null };
}

export function loadHunt(stateDir) {
  try {
    const h = JSON.parse(fs.readFileSync(huntFile(stateDir), "utf8"));
    return { ...emptyHunt(), ...h, reports: Array.isArray(h?.reports) ? h.reports : [] };
  } catch {
    return emptyHunt();
  }
}

export function saveHunt(stateDir, h) {
  ensurePrivateDir(stateDir);
  const file = huntFile(stateDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(h, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/** The reports that count (filed: an issue number or address is known). */
const filed = (h) => h.reports.filter((r) => r.number || r.url);

/** Everything the hunt shows: points, rank, streak, badges. */
export function summaryOf(h, now = new Date()) {
  const reports = filed(h);
  const points = reports.reduce((s, r) => s + pointsFor({ status: r.status, streakBonus: r.streak_bonus }), 0);
  const { rank, next, from } = rankOf(points);
  const streak = streakOf(
    reports.filter((r) => r.status !== "invalid").map((r) => r.day),
    now,
  );
  const good = (r) => r.status === "confirmed" || r.status === "fixed";
  const has = {
    "first-report": reports.length >= 1,
    "first-confirmed": reports.some(good),
    "spark-tamer": reports.some((r) => good(r) && r.gb10),
    "night-owl": reports.some((r) => r.hour !== undefined && r.hour < 5),
    "streak-3": streak.longest >= 3,
    "streak-7": streak.longest >= 7,
    "ten-reports": reports.length >= 10,
    squasher: reports.filter((r) => r.status === "fixed").length >= 5,
  };
  return {
    points,
    rank,
    next: next?.name ?? null,
    toNext: next ? next.at - points : 0,
    progress: next ? (points - from) / (next.at - from) : 1,
    streak: streak.current,
    longest: streak.longest,
    badges: BADGES.filter((b) => has[b.id]),
    reports,
  };
}

/** What changed between two summaries: points gained, a new rank, new badges. */
export function newsOf(before, after) {
  const had = new Set(before.badges.map((b) => b.id));
  return {
    gained: after.points - before.points,
    rankUp: after.rank !== before.rank && after.points > before.points ? after.rank : null,
    badges: after.badges.filter((b) => !had.has(b.id)),
  };
}

/**
 * Note a filed report (mutates `h`); returns the news. The day's first report
 * gets the streak bonus.
 */
export function recordFiled(h, { number = null, url = null, title = "", kind = "bug", gb10 = false, now = new Date() } = {}) {
  const before = summaryOf(h, now);
  const day = dayOf(now);
  const firstToday = !filed(h).some((r) => r.day === day);
  if (number && h.reports.some((r) => r.number === number)) {
    return { ...newsOf(before, before), duplicate: true };
  }
  h.reports.push({ number, url, title: String(title).slice(0, 200), kind, gb10: Boolean(gb10), filed_at: new Date(now).toISOString(), day, hour: new Date(now).getHours(), streak_bonus: firstToday, status: "open" });
  return newsOf(before, summaryOf(h, now));
}

// ─── Status sync with GitHub ────────────────────────────────────────────

const FINAL = new Set(["fixed", "invalid", "duplicate"]);

/**
 * Ask GitHub what became of this computer's issues (unauthenticated GET of
 * api.github.com/repos/enclawed/crowdcode/issues/N, through `get`: web.mjs's httpGet,
 * public addresses only). At most once per SYNC_EVERY_MS unless `force`. A 403 or 429
 * (the rate limit) stops quietly. Returns { synced, rateLimited, changed: [{ number, from, to }], news }.
 */
export async function syncHunt({ stateDir, get, now = new Date(), force = false } = {}) {
  const h = loadHunt(stateDir);
  const open = h.reports.filter((r) => Number.isInteger(r.number) && !FINAL.has(r.status));
  const last = h.last_sync ? Date.parse(h.last_sync) : 0;
  if (!open.length || (!force && now.getTime() - last < SYNC_EVERY_MS)) {
    return { synced: false, rateLimited: false, changed: [], news: null };
  }
  const before = summaryOf(h, now);
  const changed = [];
  let rateLimited = false;
  for (const r of open) {
    let res;
    try {
      res = await get(`https://api.github.com/repos/${REPO}/issues/${r.number}`);
    } catch {
      continue; // offline, or GitHub did not answer: next time
    }
    if (res.status === 403 || res.status === 429) {
      rateLimited = true;
      break;
    }
    if (res.status !== 200) {
      continue;
    }
    let issue;
    try {
      issue = JSON.parse(Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body));
    } catch {
      continue;
    }
    const to = statusOf(issue);
    if (to !== r.status) {
      changed.push({ number: r.number, title: r.title, from: r.status, to });
      r.status = to;
    }
  }
  h.last_sync = new Date(now).toISOString();
  saveHunt(stateDir, h);
  return { synced: true, rateLimited, changed, news: newsOf(before, summaryOf(h, now)) };
}

// ─── What the person sees ───────────────────────────────────────────────

/** "+10 points · Tracker · 3-day streak · 40 to Hunter" */
export function oneLine(s, gained = null) {
  const parts = [];
  if (gained) {
    parts.push(`${gained > 0 ? "+" : ""}${gained} points`);
  } else {
    parts.push(`${s.points} points`);
  }
  parts.push(s.rank);
  if (s.streak > 0) {
    parts.push(`${s.streak}-day streak`);
  }
  parts.push(s.next ? `${s.toNext} to ${s.next}` : "top rank");
  return parts.join(" · ");
}

/** The news of a filing or a sync as lines: the summary, then a new rank and badges. */
export function newsLines(s, news) {
  const lines = [oneLine(s, news?.gained || null)];
  if (news?.rankUp) {
    lines.push(`rank up: you are now a ${news.rankUp}`);
  }
  for (const b of news?.badges ?? []) {
    lines.push(`new badge: ${b.name} (${b.what})`);
  }
  return lines;
}

const STATUS_WORD = { open: "open", confirmed: "confirmed", fixed: "fixed", duplicate: "duplicate", invalid: "not a bug", closed: "closed" };

/** `ccode bugs`: points, rank and a progress bar, streak, badges, and the reports with their status. */
export function statsText(h, now = new Date(), { color = false } = {}) {
  const s = summaryOf(h, now);
  const paint = (rgb, t) => (color ? `\u001b[38;2;${rgb.join(";")}m${t}\u001b[0m` : t);
  const width = 24;
  const fill = Math.max(0, Math.min(width, Math.round(s.progress * width)));
  const bar = `${paint(BRAND_RGB.light, "█".repeat(fill))}${paint(BRAND_RGB.blue, "░".repeat(width - fill))}`;
  const out = [];
  out.push(`Bug hunter: ${s.rank}, ${s.points} points`);
  out.push(`  ${bar}  ${s.next ? `${s.toNext} to ${s.next}` : "top rank: Legend"}`);
  out.push(`  streak: ${s.streak ? `${s.streak} day(s)` : "none right now"} (longest ${s.longest})`);
  out.push(`  badges: ${s.badges.length ? s.badges.map((b) => b.name).join(", ") : "none yet"}`);
  out.push(`  leaderboard on enclawed.com: ${h.leaderboard === true ? "yes, under your GitHub name" : h.leaderboard === false ? "no" : "not asked yet (asked at your first report)"}`);
  const pending = h.reports.filter((r) => !r.number && !r.url);
  if (!s.reports.length) {
    out.push("");
    out.push("No reports yet. Found a bug? ccode report \"what went wrong\" (or /report in a session).");
  } else {
    out.push("");
    out.push("Your reports:");
    for (const r of s.reports) {
      const pts = pointsFor({ status: r.status, streakBonus: r.streak_bonus });
      out.push(`  ${r.number ? `#${r.number}`.padEnd(6) : "  -   "} ${String(STATUS_WORD[r.status] ?? r.status).padEnd(10)} ${String(pts).padStart(4)} pts  ${r.title}`);
    }
  }
  if (pending.length) {
    out.push(`  (${pending.length} report(s) opened in the browser but not claimed: ccode bugs claim ISSUE-URL)`);
  }
  out.push("");
  out.push(`Statuses come from GitHub (${h.last_sync ? `last checked ${h.last_sync.slice(0, 16).replace("T", " ")} UTC` : "not checked yet"}; ccode bugs sync checks now).`);
  return out.join("\n");
}

// ─── Celebrations ───────────────────────────────────────────────────────

const CONFETTI = "*+.o'`~^";
/** Frames of an animation, one line each: confetti (filed, rank up) or a bug being squashed (confirmed, fixed). */
export function framesOf(kind = "filed", { width = 30, color = false, seed = 7 } = {}) {
  let x = seed;
  const rand = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  const paint = (rgb, t) => (color ? `\u001b[38;2;${rgb.join(";")}m${t}\u001b[0m` : t);
  const tones = [BRAND_RGB.blue, BRAND_RGB.light, BRAND_RGB.white];
  if (kind === "squash") {
    const bug = "}o{";
    return [0, 1, 2, 3, 4, 5].map((i) => {
      const pos = Math.min(i * 4, 16);
      const left = " ".repeat(pos);
      if (i < 4) {
        return `  ${left}${paint(BRAND_RGB.light, bug)}${" ".repeat(Math.max(0, 18 - pos))}${paint(BRAND_RGB.white, "[#]")}`;
      }
      return `  ${" ".repeat(16)}${paint(BRAND_RGB.white, i === 4 ? "[#]}o{" : " *splat* ")}${i === 5 ? paint(BRAND_RGB.light, " squashed") : ""}`;
    });
  }
  return [0, 1, 2, 3, 4, 5, 6].map(() => {
    let line = "  ";
    for (let i = 0; i < width; i++) {
      line += rand() < 0.35 ? paint(tones[Math.floor(rand() * tones.length)], CONFETTI[Math.floor(rand() * CONFETTI.length)]) : " ";
    }
    return line;
  });
}

/**
 * A short celebration: a few frames (at most 1.5 s) on one line, then `lines`. Any key skips
 * it. Not a terminal, TERM=dumb or CROWDCODE_NO_ANIMATION: only the lines. NO_COLOR: no colours.
 */
export async function celebrate(lines, { out = process.stdout, input = null, kind = "filed", env = process.env, tty = Boolean(out.isTTY), frameMs = 150, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const color = tty && !env.NO_COLOR && env.TERM !== "dumb";
  const animate = tty && env.TERM !== "dumb" && !env.CROWDCODE_NO_ANIMATION;
  const mark = (t) => (color ? `\u001b[1m\u001b[38;2;${BRAND_RGB.light.join(";")}m${t}\u001b[0m` : t);
  if (animate) {
    let skipped = false;
    const skip = () => {
      skipped = true;
    };
    input?.on?.("data", skip);
    try {
      const frames = framesOf(kind === "confirmed" || kind === "fixed" ? "squash" : "filed", { color });
      const per = Math.min(frameMs, Math.floor(1500 / frames.length));
      for (const f of frames) {
        if (skipped) {
          break;
        }
        out.write(`\r\u001b[2K${f}`);
        await sleep(per);
      }
    } finally {
      input?.off?.("data", skip);
      out.write("\r\u001b[2K");
    }
  }
  const [first, ...rest] = lines;
  out.write(`  ${mark("*")} ${first}\n${rest.map((l) => `    ${l}\n`).join("")}`);
}
