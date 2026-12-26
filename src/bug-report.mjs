// Bug reports, as GitHub issues on the public repository enclawed/crowdcode.
//
// collect() gathers what helps fix a bug and nothing private: CrowdCode™'s,
// Enclawed's and Node.js's versions (and vLLM's and llama.cpp's when they are
// configured), the system and the GPU, the error and the last lines of a log,
// all redacted: Enclawed's DLP (dlpRedact, from its framework) removes keys and
// tokens, the home directory becomes "~", the user name "<user>", this
// computer's names "<host>". Never project source code, never file contents.
//
// The person sees the whole report before anything leaves, can change its
// title and description, drop log lines, or cancel. send() files it with
// `gh issue create` when the GitHub CLI is installed and signed in; otherwise
// it prints a prefilled https://github.com/enclawed/crowdcode/issues/new link
// (clickable, and plain to copy: over SSH it is opened on the person's own
// computer). A security vulnerability never goes to a public issue: it goes
// privately to security@enclawed.com as a draft in the person's mail program.
// The agent has no part in this: it has no email tool and no reporting tool.

import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO, celebrate, loadHunt, newsLines, recordFiled, saveHunt, statsText, summaryOf, syncHunt } from "./bug-hunt.mjs";
import { ensurePrivateDir } from "./state.mjs";
import { REPORT_TO, openLink } from "./report.mjs";
import { mobileOf, systemName } from "./platform.mjs";

export const SECURITY_TO = REPORT_TO; // security@enclawed.com: vulnerabilities, privately
export const FEEDBACK_TO = "support@enclawed.com"; // general feedback, by mail if the person prefers
export const ISSUES_URL = `https://github.com/${REPO}/issues`;
export const URL_LIMIT = 7500;
export const LABELS = ["bug", "from-crowdcode"];
export const KINDS = ["bug", "enclawed-question", "server", "security"];
const LOG_LINES = 40;
const LEADERBOARD_LINE = (yes) => `show me on the enclawed.com leaderboard: ${yes ? "yes" : "no"}`;

const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version;
  } catch {
    return null;
  }
})();

// ─── Redaction ──────────────────────────────────────────────────────────

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** This computer's names: its hostname and the hostname's first label. */
export function hostnamesOf(hostname = os.hostname()) {
  const h = String(hostname ?? "").trim();
  const names = new Set([h, h.split(".")[0]].filter((n) => n.length >= 3 && n.toLowerCase() !== "localhost"));
  return [...names].sort((a, b) => b.length - a.length);
}

/** Enclawed's DLP redaction (the framework's dlpRedact), or null when the framework does not have it. */
export async function loadDlp() {
  try {
    const { loadFramework } = await import("./enclawed.mjs");
    const f = await loadFramework();
    return typeof f.dlpRedact === "function" ? (t) => String(f.dlpRedact(t)) : null;
  } catch {
    return null;
  }
}

/**
 * A redactor: Enclawed's DLP first (keys, tokens, passwords), then the home directory
 * as "~", the user name as "<user>" and this computer's names as "<host>".
 */
export function redactor({ home = os.homedir(), user = safeUser(), hosts = hostnamesOf(), dlp = null } = {}) {
  const rules = [];
  for (const h of [home, home && home.replace(/\\/g, "/")].filter((x, i, a) => x && x.length > 1 && a.indexOf(x) === i)) {
    rules.push([new RegExp(`${escapeRe(h)}(?=[\\\\/]|\\b|$)`, "g"), "~"]);
  }
  if (user && user.length >= 2) {
    rules.push([new RegExp(`(?<![A-Za-z0-9_])${escapeRe(user)}(?![A-Za-z0-9_])`, "gi"), "<user>"]);
  }
  for (const h of hosts) {
    rules.push([new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(h)}(?![A-Za-z0-9_-])`, "gi"), "<host>"]);
  }
  return (text) => {
    if (text === null || text === undefined) {
      return text;
    }
    let t = String(text);
    if (dlp) {
      try {
        t = dlp(t);
      } catch {
        // the DLP refused this text: keep going with the other rules
      }
    }
    for (const [re, to] of rules) {
      t = t.replace(re, to);
    }
    return t;
  };
}

function safeUser() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? null;
  }
}

// ─── What is collected ──────────────────────────────────────────────────

const run = (cmd, args, { timeout = 3000 } = {}) =>
  new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
    } catch (err) {
      resolve({ ok: false, code: err?.code ?? 1, stdout: "", stderr: String(err?.message ?? err) });
    }
  });

/** vLLM's and llama.cpp's versions, for the runtimes configured on this computer (not over SSH). */
export async function runtimeVersions(servers = [], { runImpl = run, exists = fs.existsSync, readdir = fs.readdirSync } = {}) {
  const out = {};
  for (const s of servers) {
    if (s.kind !== "local") {
      continue;
    }
    try {
      if (s.engine === "vllm" && !out.vllm && path.isAbsolute(s.bin ?? "")) {
        // The installed distribution's folder name says its version: no slow `import vllm`.
        const lib = path.join(path.dirname(path.dirname(s.bin)), "lib");
        for (const py of exists(lib) ? readdir(lib).filter((d) => /^python3/.test(d)) : []) {
          const sp = path.join(lib, py, "site-packages");
          const dist = exists(sp) ? readdir(sp).find((d) => /^vllm-[\w.+]+\.dist-info$/.test(d)) : null;
          if (dist) {
            out.vllm = dist.replace(/^vllm-/, "").replace(/\.dist-info$/, "");
            break;
          }
        }
      }
      if (s.engine === "llama.cpp" && !out["llama.cpp"] && s.bin) {
        const r = await runImpl(s.bin, ["--version"]);
        const m = /version:\s*(\S+)(?:\s*\(([0-9a-f]+)\))?/i.exec(`${r.stdout}\n${r.stderr}`);
        if (m) {
          out["llama.cpp"] = m[2] ? `${m[1]} (${m[2]})` : m[1];
        }
      }
    } catch {
      // not found: the report goes without it
    }
  }
  return out;
}

/** The last lines of a log file (bug kind), or the cause and last lines of a server's (server kind). */
async function logLinesOf(kind, logFile) {
  if (!logFile) {
    return [];
  }
  if (kind === "server") {
    const { tail } = await import("./servers.mjs");
    return tail(logFile, 20).split("\n");
  }
  try {
    return fs.readFileSync(logFile, "utf8").split("\n").filter((l, i, a) => l !== "" || i < a.length - 1).slice(-LOG_LINES);
  } catch {
    return [];
  }
}

/** A GB10 (DGX Spark) is the GPU: the dgx-spark label. */
export const isGb10 = (gpu) => /\bGB10\b|DGX Spark/i.test(String(gpu ?? ""));

/**
 * Gather a report, redacted. kinds: "bug" (default), "enclawed-question" (what Enclawed
 * asked, why, its codes: no file contents), "server" (a model server that did not start:
 * its log's cause lines), "security" (goes privately by email only).
 * Returns the report; markdownOf(report) is its issue body.
 */
export async function collect({ kind = "bug", title = "", what = "", expected = "", error = null, logFile = null, req = null, server = null, env = process.env, now = new Date(), versions = null, gpu = undefined, servers = undefined, dlp = undefined, redact = null, runImpl = run } = {}) {
  if (!KINDS.includes(kind)) {
    throw new Error(`unknown report kind ${kind}`);
  }
  const red = redact ?? redactor({ dlp: dlp === undefined ? await loadDlp() : dlp });
  let configured = servers;
  if (configured === undefined) {
    try {
      const { loadServers } = await import("./servers.mjs");
      configured = loadServers(env);
    } catch {
      configured = [];
    }
  }
  let gpuText = gpu;
  if (gpuText === undefined) {
    try {
      const { describeHardware, detectHardware } = await import("./hardware.mjs");
      gpuText = describeHardware(await detectHardware());
    } catch {
      gpuText = "unknown";
    }
  }
  let v = versions;
  if (!v) {
    let enclawed = null;
    try {
      enclawed = (await import("./enclawed.mjs")).enclawedVersion();
    } catch {
      enclawed = null;
    }
    v = { crowdcode: VERSION, enclawed, node: process.versions.node, ...(await runtimeVersions(configured, { runImpl })) };
  }
  const environment = {
    crowdcode: v.crowdcode ?? "?",
    enclawed: v.enclawed ?? "?",
    node: v.node ?? process.versions.node,
    ...(v.vllm ? { vllm: v.vllm } : {}),
    ...(v["llama.cpp"] ? { "llama.cpp": v["llama.cpp"] } : {}),
    os: v.os ?? `${systemName(mobileOf({ env }))} ${os.release()} (${process.arch})`,
    gpu: gpuText ?? "unknown",
  };
  let t = String(title ?? "").trim();
  let w = String(what ?? "").trim();
  let x = String(expected ?? "").trim();
  let details = [];
  if (kind === "enclawed-question" && req) {
    // What Enclawed asked, why and its codes; the summary is Enclawed's one line, never a file's content.
    t ||= `Enclawed asked when it should not have (${req.tool ?? "?"})`;
    details = [
      `Enclawed asked before: ${req.effect?.summary ?? req.tool ?? "?"}`,
      `Why Enclawed asked: ${req.reason ?? "?"}`,
      `Codes: ${(req.codes ?? []).join(", ") || "none"}`,
      ...(req.remember ? [`"always" would cover: ${req.remember}`] : []),
      ...(req.rememberNot ? [`"always" was not possible: ${req.rememberNot}`] : []),
    ];
    w ||= "Enclawed asked me about this action, and I think it should not have.";
    x ||= "Enclawed allows this without asking.";
  }
  if (kind === "server") {
    t ||= `Model server ${server?.name ?? ""} did not start`.replace(/\s+/g, " ").trim();
    if (server?.engine) {
      details.push(`Server: ${server.name ?? "?"} (${server.engine}${server.kind === "ssh" ? ", over SSH" : ""})`);
    }
    w ||= "The model server stopped while starting.";
    x ||= "The model server starts.";
  }
  const firstLine = w.split("\n")[0];
  t ||= firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
  t ||= kind === "security" ? "Security report" : "Bug report";
  const logs = (await logLinesOf(kind, logFile)).map((l) => red(l));
  const report = {
    kind,
    at: new Date(now).toISOString(),
    title: red(t),
    what: red(w),
    expected: red(x),
    details: details.map(red),
    error: error ? red(String(error?.message ?? error)) : null,
    environment: Object.fromEntries(Object.entries(environment).map(([k, val]) => [k, red(String(val))])),
    logs,
    log_file: logFile ? red(logFile) : null,
    leaderboard: false,
    labels: kind === "security" ? [] : [...LABELS, ...(isGb10(gpuText) ? ["dgx-spark"] : [])],
    gb10: isGb10(gpuText),
    issue: null,
  };
  // The redactor goes with the report (not saved): edits are redacted with it too.
  Object.defineProperty(report, "redact", { value: red, enumerable: false });
  return report;
}

const ENV_NAMES = { crowdcode: "CrowdCode", enclawed: "Enclawed", node: "Node.js", vllm: "vLLM", "llama.cpp": "llama.cpp", os: "OS", gpu: "GPU" };

/** The issue body: the fixed structure of .github/ISSUE_TEMPLATE/bug_report.yml. */
export function markdownOf(report, { logs = report.logs, logNote = null } = {}) {
  const fence = (s) => {
    const ticks = "`".repeat(Math.max(3, ...[...String(s).matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `${ticks}text\n${s}\n${ticks}`;
  };
  const what = [report.what || "_(not given)_"];
  if (report.details?.length) {
    what.push("", ...report.details.map((d) => `- ${d}`));
  }
  if (report.error) {
    what.push("", "Error:", "", fence(report.error));
  }
  const env = Object.entries(report.environment).map(([k, v]) => `- ${ENV_NAMES[k] ?? k}: ${v}`);
  const logText = logs.length ? fence(logs.join("\n")) : "_(none)_";
  return [
    "### What happened",
    "",
    ...what,
    "",
    "### Expected",
    "",
    report.expected || "_(not given)_",
    "",
    "### Environment",
    "",
    ...env,
    "",
    "### Logs (redacted)",
    "",
    ...(logNote ? [logNote, ""] : []),
    logText,
    "",
    "### Leaderboard",
    "",
    LEADERBOARD_LINE(report.leaderboard === true),
    "",
    `<sub>Filed with ccode report (CrowdCode ${report.environment.crowdcode}, kind: ${report.kind}).</sub>`,
    "",
  ].join("\n");
}

/**
 * What an issue body says about the leaderboard: true, false, or null (nothing). Reads this
 * module's line ("show me on the enclawed.com leaderboard: yes") and the issue form's checkbox.
 */
export function leaderboardChoice(body) {
  const b = String(body ?? "");
  const line = /show me on the enclawed\.com leaderboard:\s*(yes|no)\b/i.exec(b);
  if (line) {
    return line[1].toLowerCase() === "yes";
  }
  const box = /-\s*\[([ xX])\]\s*show me on the enclawed\.com (?:bug hunters )?(?:board|leaderboard)/i.exec(b);
  return box ? box[1] !== " " : null;
}

/** Whether an issue body says "show me on the leaderboard". */
export const leaderboardOptIn = (body) => leaderboardChoice(body) === true;

// ─── Sending ────────────────────────────────────────────────────────────

/** The prefilled new-issue address, at most `limit` characters: log lines are cut first (oldest first), then the text. */
export function prefilledUrl(report, { limit = URL_LIMIT } = {}) {
  const make = (body) => {
    const q = new URLSearchParams({ title: report.title, body });
    if (report.labels?.length) {
      q.set("labels", report.labels.join(","));
    }
    return `${ISSUES_URL}/new?${q.toString().replace(/\+/g, "%20")}`;
  };
  let logs = report.logs;
  let url = make(markdownOf(report));
  let cut = 0;
  while (url.length > limit && logs.length) {
    cut = Math.max(cut + 1, Math.ceil(cut * 1.3));
    logs = report.logs.slice(Math.min(cut, report.logs.length));
    const note = `_(${report.logs.length - logs.length} earlier log line(s) cut to fit the link; the full report is saved on the reporter's computer)_`;
    url = make(markdownOf(report, { logs, logNote: note }));
  }
  if (url.length > limit) {
    // Still too long without logs: the description is shortened.
    let keep = report.what.length;
    while (url.length > limit && keep > 0) {
      keep = Math.floor(keep * 0.8);
      url = make(markdownOf({ ...report, what: `${report.what.slice(0, keep)}\n_(shortened to fit the link)_`, error: report.error?.slice(0, keep) ?? null }, { logs: [], logNote: "_(log lines cut to fit the link)_" }));
    }
  }
  return url;
}

/** A clickable link (OSC 8) on a terminal; the text alone elsewhere. */
export const hyperlink = (url, text, tty) => (tty ? `\u001b]8;;${url}\u001b\\${text}\u001b]8;;\u001b\\` : text);

/** Whether a browser can open here: a desktop session, not a plain SSH login. */
export function hasDesktop({ env = process.env, platform = process.platform } = {}) {
  if (env.CROWDCODE_NO_OPEN) {
    return false;
  }
  if (platform === "darwin" || platform === "win32") {
    return !env.SSH_CONNECTION;
  }
  if (env.WSL_DISTRO_NAME || env.TERMUX_VERSION) {
    return true;
  }
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

const ISSUE_URL_RE = new RegExp(`https://github\\.com/${escapeRe(REPO)}/issues/(\\d+)`);

/** An issue's number from its address or "#12" or "12", or null. */
export function issueNumberOf(text) {
  const t = String(text ?? "").trim();
  const m = ISSUE_URL_RE.exec(t) ?? /^#?(\d{1,7})$/.exec(t);
  return m ? Number(m[1]) : null;
}

/**
 * Send a report. security: a mail draft to security@enclawed.com (and its address printed).
 * Otherwise: `gh issue create` when gh is installed and signed in (labels that do not exist
 * yet: tried again without them), else the prefilled link, printed (and opened when a
 * browser can open here). Returns { via: "gh"|"link"|"email", url, number, opened }.
 */
export async function send(report, { env = process.env, say = (t) => process.stdout.write(`${t}\n`), tty = false, runImpl = run, open = openLink, allowGh = true, file = null } = {}) {
  if (report.kind === "security") {
    const subject = `CrowdCode security report: ${report.title}`;
    const body = [`${report.what}`, "", ...report.details, "", ...Object.entries(report.environment).map(([k, v]) => `${ENV_NAMES[k] ?? k}: ${v}`), "", file ? `The full report is saved at ${(report.redact ?? ((x) => x))(file)}` : ""].join("\n").slice(0, 700);
    const url = `mailto:${SECURITY_TO}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    const opened = hasDesktop({ env }) ? await open(url) : false;
    say(opened ? `your mail program has a draft to ${SECURITY_TO}: check it and press Send` : `please email ${SECURITY_TO}${file ? ` (the report is saved at ${file})` : ""}`);
    say(`security reports go privately to ${SECURITY_TO}, never to a public issue`);
    return { via: "email", url, number: null, opened };
  }
  const gh = env.CROWDCODE_GH || "gh";
  if (allowGh) {
    const auth = await runImpl(gh, ["auth", "status", "--hostname", "github.com"], { timeout: 15_000 });
    if (auth.ok) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crowdcode-report-"));
      const bodyFile = path.join(dir, "body.md");
      try {
        fs.writeFileSync(bodyFile, markdownOf(report), { mode: 0o600 });
        const base = ["issue", "create", "--repo", REPO, "--title", report.title, "--body-file", bodyFile];
        let r = await runImpl(gh, report.labels.length ? [...base, "--label", report.labels.join(",")] : base, { timeout: 60_000 });
        if (!r.ok && report.labels.length && /label/i.test(`${r.stderr}${r.stdout}`)) {
          r = await runImpl(gh, base, { timeout: 60_000 });
        }
        const m = ISSUE_URL_RE.exec(`${r.stdout}\n${r.stderr}`);
        if (r.ok && m) {
          return { via: "gh", url: m[0], number: Number(m[1]), opened: false };
        }
        say(`gh could not create the issue (${(r.stderr || r.stdout).trim().split("\n")[0].slice(0, 200) || "no reason given"}); here is a link instead`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  const url = prefilledUrl(report);
  say(`open this to file the issue on GitHub (${hyperlink(url, "click here", tty)}, or copy the address to a browser on your own computer):`);
  say(url);
  const opened = hasDesktop({ env }) ? await open(url) : false;
  if (opened) {
    say("(your browser has it open: check it and press Submit new issue)");
  }
  return { via: "link", url, number: null, opened };
}

// ─── Saving ─────────────────────────────────────────────────────────────

/** Save the report (0600) under <state>/reports; again with its issue once known. Returns its path. */
export function saveBugReport(stateDir, report, file = null) {
  const dir = ensurePrivateDir(path.join(stateDir, "reports"));
  const f = file ?? path.join(dir, `${report.at.replace(/[:.]/g, "-")}-${report.kind}.json`);
  fs.writeFileSync(f, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return f;
}

/** A model server that did not start: kept so `ccode report --last-server-error` can report it. */
export function saveLastServerError(stateDir, { message, server = null, log = null, now = new Date() }) {
  const dir = ensurePrivateDir(path.join(stateDir, "reports"));
  const f = path.join(dir, "last-server-error.json");
  const logFile = log ?? /Last lines of (\S+?):\n/.exec(String(message))?.[1] ?? /log: (\S+)\s*$/.exec(String(message))?.[1] ?? null;
  fs.writeFileSync(f, `${JSON.stringify({ at: new Date(now).toISOString(), message: String(message), server: server ? { name: server.name, engine: server.engine ?? null, kind: server.kind ?? null } : null, log: logFile }, null, 2)}\n`, { mode: 0o600 });
  return f;
}

export function loadLastServerError(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, "reports", "last-server-error.json"), "utf8"));
  } catch {
    return null;
  }
}

/** The server named in an error ("server NAME (...)"), from the configured ones. */
export function serverOfError(message, servers = []) {
  const name = /server ([a-z0-9-]+)/.exec(String(message ?? ""))?.[1];
  return servers.find((s) => s.name === name) ?? (name ? { name } : null);
}

// ─── Review: shown in full, edited, confirmed ───────────────────────────

/** The report as the person sees it before sending: title, body, log lines numbered. */
export function previewOf(report) {
  const where = report.kind === "security" ? `privately by email to ${SECURITY_TO} (never a public issue)` : `a public GitHub issue on ${REPO}`;
  const body = markdownOf(report, { logs: report.logs.map((l, i) => `${String(i + 1).padStart(3)}| ${l}`) });
  return [`This report goes as ${where}. Everything in it:`, "", `Title: ${report.title}`, ...(report.labels.length ? [`Labels: ${report.labels.join(", ")}`] : []), "", body.trimEnd()].join("\n");
}

/** "3,5-9" (1-based) -> a set of 0-based indexes; "all" -> every line. */
export function linesToDrop(spec, count) {
  const out = new Set();
  const s = String(spec ?? "").trim().toLowerCase();
  if (s === "all" || s === "*") {
    for (let i = 0; i < count; i++) {
      out.add(i);
    }
    return out;
  }
  for (const part of s.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) {
      continue;
    }
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
      if (i >= 1 && i <= count) {
        out.add(i - 1);
      }
    }
  }
  return out;
}

/** Open the body in $VISUAL/$EDITOR (a terminal only); returns the edited text or null. */
export function editInEditor(text, { env = process.env, spawn = spawnSync } = {}) {
  const editor = env.VISUAL || env.EDITOR;
  if (!editor) {
    return null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crowdcode-report-"));
  const f = path.join(dir, "report.md");
  try {
    fs.writeFileSync(f, text, { mode: 0o600 });
    const r = spawn(editor, [f], { stdio: "inherit", shell: process.platform === "win32" || /\s/.test(editor) });
    if (r.status !== 0) {
      return null;
    }
    return fs.readFileSync(f, "utf8");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Parse an edited body back into the report (the sections of markdownOf). */
export function applyEditedBody(report, text) {
  const red = report.redact ?? ((x) => x);
  const section = (name) => {
    const m = new RegExp(`^### ${name}[^\\n]*\\n([\\s\\S]*?)(?=^### |(?![\\s\\S]))`, "m").exec(text);
    return m ? m[1].trim() : null;
  };
  const what = section("What happened");
  const expected = section("Expected");
  const logs = section("Logs");
  if (what !== null) {
    report.what = red(what.replace(/\n+Error:\n\n```+text\n[\s\S]*?\n```+\s*$/, "").replace(/\n+(- .*\n?)+$/, "").trim());
    if (!/\nError:\n/.test(what)) {
      report.error = null;
    }
  }
  if (expected !== null) {
    report.expected = red(expected.replace(/^_\(not given\)_$/, ""));
  }
  if (logs !== null) {
    const m = /```+text\n([\s\S]*?)\n```+/.exec(logs);
    report.logs = m ? m[1].split("\n").map((l) => red(l.replace(/^\s*\d+\| /, ""))) : [];
  }
  return report;
}

/**
 * Show the report in full and let the person send it, change it, or cancel.
 * ask(prompt) -> a line, or null (input closed: cancelled). editor: a function
 * (text) -> text|null, offered as "x" when given. Returns true to send.
 */
export async function reviewReport(report, { ask, say, editor = null }) {
  const red = report.redact ?? ((x) => x);
  for (;;) {
    say("");
    say(previewOf(report));
    say("");
    const keys = ["Enter: send", "t: title", "d: description", "e: expected", ...(report.logs.length ? ["l: drop log lines"] : []), ...(report.error ? ["r: remove the error"] : []), ...(editor ? ["x: edit all in $EDITOR"] : []), "c: cancel"];
    const a = await ask(`${keys.join("  ")} > `);
    if (a === null || a === undefined) {
      return false;
    }
    const k = String(a).trim().toLowerCase();
    if (k === "" || k === "s" || k === "send" || k === "y" || k === "yes") {
      return true;
    }
    if (k === "c" || k === "cancel" || k === "n" || k === "no" || k === "q") {
      return false;
    }
    if (k === "t") {
      const v = await ask("New title: ");
      if (v === null) {
        return false;
      }
      if (v.trim()) {
        report.title = red(v.trim().slice(0, 200));
      }
    } else if (k === "d") {
      const v = await ask("What happened (one line; \\n for a new line): ");
      if (v === null) {
        return false;
      }
      if (v.trim()) {
        report.what = red(v.trim().replace(/\\n/g, "\n"));
      }
    } else if (k === "e") {
      const v = await ask("What did you expect? ");
      if (v === null) {
        return false;
      }
      report.expected = red(v.trim());
    } else if (k === "l" && report.logs.length) {
      const v = await ask(`Log lines to drop (e.g. 3,5-9, or all; 1-${report.logs.length}): `);
      if (v === null) {
        return false;
      }
      const drop = linesToDrop(v, report.logs.length);
      report.logs = report.logs.filter((_, i) => !drop.has(i));
      say(`dropped ${drop.size} line(s)`);
    } else if (k === "r" && report.error) {
      report.error = null;
    } else if (k === "x" && editor) {
      const edited = editor(markdownOf(report));
      if (edited !== null) {
        applyEditedBody(report, edited);
      }
    } else {
      say(`not a choice: ${k}`);
    }
  }
}

// ─── The whole flow ─────────────────────────────────────────────────────

/**
 * Collect, review, save, send and score one report. `io`: { ask, say, out, input, tty, editor,
 * toast } (ask returns null when the input closed). Returns { sent, cancelled, result, file, line }.
 */
export async function fileReport(opts, io) {
  const { stateDir, env = process.env, now = new Date(), allowGh = true, runImpl = run, open = openLink } = opts;
  const { ask, say } = io;
  const report = opts.report ?? (await collect({ ...opts, env, now, runImpl }));
  const hunt = loadHunt(stateDir);
  if (report.kind !== "security") {
    if (hunt.leaderboard === null || hunt.leaderboard === undefined) {
      const a = await ask("Show your GitHub name on the enclawed.com bug hunters board? [y/N] ");
      if (a === null) {
        say("cancelled: nothing was sent");
        return { sent: false, cancelled: true };
      }
      hunt.leaderboard = /^y(es)?$/i.test(String(a).trim());
      saveHunt(stateDir, hunt);
      say(hunt.leaderboard ? "you are on the board (each report says so; ccode bugs shows your standing)" : "not on the board (your reports still count here)");
    }
    report.leaderboard = hunt.leaderboard === true;
  }
  if (!(await reviewReport(report, { ask, say, editor: io.editor ?? null }))) {
    say("cancelled: nothing was sent");
    return { sent: false, cancelled: true };
  }
  const file = saveBugReport(stateDir, report);
  const result = await send(report, { env, say, tty: Boolean(io.tty), runImpl, open, allowGh, file });
  report.issue = { via: result.via, url: result.url.startsWith("mailto:") ? null : result.url, number: result.number };
  saveBugReport(stateDir, report, file);
  if (result.via === "email") {
    say(`report saved at ${file}`);
    return { sent: true, result, file, line: `report saved at ${file}; sent privately to ${SECURITY_TO}` };
  }
  let number = result.number;
  let url = result.via === "gh" ? result.url : null;
  if (result.via === "link") {
    const a = await ask("Once it is filed, paste the issue's address here for your points (Enter to skip): ");
    number = issueNumberOf(a);
    if (number) {
      url = `${ISSUES_URL}/${number}`;
      report.issue = { via: "link", url, number };
      saveBugReport(stateDir, report, file);
    }
  }
  if (!number) {
    hunt.reports.push({ number: null, url: null, title: report.title, kind: report.kind, gb10: report.gb10, filed_at: new Date(now).toISOString(), day: null, status: "open", pending_file: file });
    saveHunt(stateDir, hunt);
    const line = `report saved at ${file}; points come once it is filed (ccode bugs claim ISSUE-URL)`;
    say(line);
    return { sent: true, result, file, line };
  }
  const news = recordFiled(hunt, { number, url, title: report.title, kind: report.kind, gb10: report.gb10, now });
  saveHunt(stateDir, hunt);
  const lines = [`filed #${number}: ${url}`, ...newsLines(summaryOf(hunt, now), news)];
  if (io.out) {
    await celebrate(lines, { out: io.out, input: io.input, kind: "filed", env, tty: Boolean(io.tty) });
  } else {
    for (const l of lines) {
      say(l);
    }
  }
  io.toast?.(lines.slice(1).join(" · "));
  return { sent: true, result, file, line: `${lines[0]} (${lines[1]})`, news };
}

// ─── `ccode report` and `ccode bugs` ────────────────────────────────────

/** A line reader for the command: answers from a terminal or piped input; null at its end. */
function commandAsker(stdin, stdout) {
  let rl = null;
  const lines = [];
  const waiting = [];
  let closed = false;
  const start = async () => {
    const readline = await import("node:readline");
    rl = readline.createInterface({ input: stdin, terminal: false });
    rl.on("line", (l) => (waiting.length ? waiting.shift()(l) : lines.push(l)));
    rl.on("close", () => {
      closed = true;
      while (waiting.length) {
        waiting.shift()(null);
      }
    });
  };
  const ask = async (p) => {
    if (!rl) {
      await start();
    }
    stdout.write(p);
    if (lines.length) {
      const l = lines.shift();
      if (!stdin.isTTY) {
        stdout.write(`${l}\n`);
      }
      return l;
    }
    if (closed) {
      stdout.write("\n");
      return null;
    }
    return new Promise((res) =>
      waiting.push((l) => {
        if (!stdin.isTTY) {
          stdout.write(`${l ?? ""}\n`);
        }
        res(l);
      }),
    );
  };
  ask.close = () => rl?.close();
  ask.pause = () => rl?.pause();
  ask.resume = () => rl?.resume();
  return ask;
}

/** `ccode bugs [sync | claim ISSUE]`, also `ccode report --stats`. */
export async function bugsCommand(rest, { env = process.env, stdout = process.stdout, get = null, now = new Date() } = {}) {
  const { stateDirReal } = await import("./state.mjs");
  const stateDir = stateDirReal(env);
  const color = Boolean(stdout.isTTY) && !env.NO_COLOR;
  if (rest[0] === "claim") {
    const number = issueNumberOf(rest[1]);
    if (!number) {
      stdout.write(`usage: ccode bugs claim ${ISSUES_URL}/NUMBER\n`);
      return 2;
    }
    const h = loadHunt(stateDir);
    const i = h.reports.findIndex((r) => !r.number && !r.url);
    const pending = i >= 0 ? h.reports.splice(i, 1)[0] : null;
    const news = recordFiled(h, { number, url: `${ISSUES_URL}/${number}`, title: pending?.title ?? `issue #${number}`, kind: pending?.kind ?? "bug", gb10: pending?.gb10 ?? false, now });
    saveHunt(stateDir, h);
    if (news.duplicate) {
      stdout.write(`#${number} is already counted\n`);
      return 0;
    }
    await celebrate([`claimed #${number}`, ...newsLines(summaryOf(h, now), news)], { out: stdout, env, tty: Boolean(stdout.isTTY) });
    return 0;
  }
  if (rest[0] === "sync") {
    const httpGet = get ?? (await import("./web.mjs")).httpGet;
    const r = await syncHunt({ stateDir, get: httpGet, now, force: true });
    if (r.rateLimited) {
      stdout.write("GitHub's rate limit for unauthenticated requests is reached: try again in an hour\n");
    }
    for (const c of r.changed) {
      stdout.write(`#${c.number}: ${c.from} -> ${c.to}\n`);
    }
    if (r.news?.gained) {
      await celebrate(newsLines(summaryOf(loadHunt(stateDir), now), r.news), { out: stdout, env, kind: "confirmed", tty: Boolean(stdout.isTTY) });
    } else if (r.synced && !r.changed.length) {
      stdout.write("no news from GitHub\n");
    } else if (!r.synced) {
      stdout.write("nothing to check: no open report of yours\n");
    }
  }
  stdout.write(`${statsText(loadHunt(stateDir), now, { color })}\n`);
  return 0;
}

/**
 * `ccode report [text...] [--security] [--last-server-error] [--stats]`.
 * Interactive: asks what is missing, shows the report, sends it on the person's Enter.
 */
export async function reportCommand(rest, o, { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, runImpl = run, open = openLink, now = new Date() } = {}) {
  if (o.stats) {
    return bugsCommand([], { env, stdout, now });
  }
  const { stateDirReal } = await import("./state.mjs");
  const stateDir = stateDirReal(env);
  const ask = commandAsker(stdin, stdout);
  const say = (t) => stdout.write(`${t}\n`);
  try {
    let kind = o.security ? "security" : "bug";
    let error = null;
    let logFile = null;
    let server = null;
    const what = rest.join(" ").trim();
    if (o.lastServerError) {
      const last = loadLastServerError(stateDir);
      if (!last) {
        stderr.write("crowdcode: no model server failure is recorded on this computer\n");
        return 1;
      }
      kind = o.security ? "security" : "server";
      error = last.message.split("\n")[0];
      logFile = last.log && fs.existsSync(last.log) ? last.log : null;
      server = last.server;
    }
    if (kind === "security") {
      say(`Security vulnerabilities are reported privately to ${SECURITY_TO}, never as a public issue.`);
    } else {
      say(`Reporting a bug to ${ISSUES_URL} (general feedback is welcome too, by email: ${FEEDBACK_TO}).`);
    }
    let text = what;
    if (!text && kind !== "server") {
      const a = await ask("What went wrong? ");
      if (a === null || !a.trim()) {
        say("cancelled: nothing was sent");
        return 1;
      }
      text = a.trim();
    }
    let expected = "";
    if (kind === "bug") {
      const a = await ask("What did you expect instead? (Enter to skip) ");
      if (a === null) {
        say("cancelled: nothing was sent");
        return 1;
      }
      expected = a.trim();
    }
    // GitHub through gh only when Enclawed's policy lets CrowdCode™ reach it.
    let allowGh = true;
    try {
      const { hostAllowed, loadPolicy } = await import("./engine.mjs");
      const { configDirOf } = await import("./servers.mjs");
      const layered = await loadPolicy({ flavor: "open", configDir: configDirOf(env) });
      allowGh = hostAllowed(layered.policy, "api.github.com") && hostAllowed(layered.policy, "github.com");
    } catch {
      allowGh = true;
    }
    const editor = stdin.isTTY && (env.VISUAL || env.EDITOR)
      ? (t) => {
          ask.pause();
          try {
            return editInEditor(t, { env });
          } finally {
            ask.resume();
          }
        }
      : null;
    const r = await fileReport({ kind, what: text, expected, error, logFile, server, stateDir, env, now, allowGh, runImpl, open }, { ask, say, out: stdout, input: stdin.isTTY ? stdin : null, tty: Boolean(stdout.isTTY), editor });
    return r.sent ? 0 : 1;
  } finally {
    ask.close();
  }
}
