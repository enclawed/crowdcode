// `ccode training`: the sessions kept as fine-tuning candidates, numbered, and
// an easy way to choose which ones the model learns from. In a terminal it is
// a picker (type numbers to tick or untick, `s N` to look at one, Enter to
// save); elsewhere a list, with `ccode training approve 1-4 7` by number.
// Nothing is trained on until the person approves it.

import readline from "node:readline";
import path from "node:path";
import fs from "node:fs";
import { listCandidates, setApproval, trainingDir } from "./training.mjs";
import { lessonsFrom, listRounds } from "./finetune.mjs";
import { liveRounds } from "./live-learn.mjs";
import { categoryOf, isLabeled, labelAll } from "./labels.mjs";
import { resolveTopics, TAXONOMY, topic } from "./taxonomy.mjs";
import { detectServer } from "./model-client.mjs";
import { loadServers, startServers } from "./servers.mjs";
import { claimSession, removeSession } from "./lifecycle.mjs";
import { ensurePrivateDir } from "./state.mjs";

/** "1-4 7 9" → [1,2,3,4,7,9] (1-based, within 1..max); throws on anything else. */
export function parseSelection(text, max) {
  const out = new Set();
  for (const part of String(text).split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) {
      throw new Error(`not a number or range: ${part}`);
    }
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    if (a < 1 || b > max || a > b) {
      throw new Error(`${part}: the list has 1 to ${max}`);
    }
    for (let i = a; i <= b; i++) {
      out.add(i);
    }
  }
  return [...out];
}

const when = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "?" : `${d.toLocaleString("en-US", { month: "short", day: "2-digit" })} ${d.toTimeString().slice(0, 5)}`;
};
const oneLine = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t.padEnd(n);
};
const firstUser = (c) => {
  const u = c.messages?.find((m) => m.role === "user");
  return c.task ?? (typeof u?.content === "string" ? u.content : Array.isArray(u?.content) ? u.content.find((p) => p.type === "text")?.text : "");
};

/** What each candidate is, for the list: its result in words, and whether it is part of a correction. */
export function describe(cands) {
  const byConv = new Map();
  for (const c of cands) {
    if (c.conversation_id) {
      if (!byConv.has(c.conversation_id)) {
        byConv.set(c.conversation_id, []);
      }
      byConv.get(c.conversation_id).push(c);
    }
  }
  return cands.map((c, i) => {
    let result = c.status === "dropped" ? `dropped (held a credential: ${(c.kinds ?? []).join(", ")})` : c.undone_at ? "undone" : c.outcome === "rolled-back" ? "rolled back" : c.outcome ? "kept" : "?";
    const conv = c.conversation_id ? byConv.get(c.conversation_id) : null;
    const k = conv ? conv.indexOf(c) : -1;
    const bad = (x) => x && (x.undone_at || x.outcome === "rolled-back");
    const good = (x) => x && (x.outcome === "kept" || x.outcome === "kept-unverified") && !x.undone_at;
    if (conv && bad(c) && good(conv[k + 1])) {
      result += ` → corrected by #${cands.indexOf(conv[k + 1]) + 1}`;
    } else if (conv && good(c) && bad(conv[k - 1])) {
      result += ` (the correction of #${cands.indexOf(conv[k - 1]) + 1})`;
    }
    if (c.live) {
      // Live learning (live-learn.mjs): the task's reward, and whether a live round learned it.
      result += ` · live ${c.live.reward > 0 ? "+" : ""}${c.live.reward}${c.approved_by === "live" ? ", learned live" : ""}`;
    }
    const t = categoryOf(c);
    return { n: i + 1, c, result, project: c.project_dir ? path.basename(c.project_dir) : "", ask: c.label?.summary ?? firstUser(c), category: t, field: topic(t) ? `${topic(t).domain} › ${topic(t).name}` : t };
  });
}

function table(rows, picked, columns) {
  const askW = Math.max(20, Math.min(56, columns - 80));
  const lines = [`      #  when          project       ${"field".padEnd(20)}  ${"what was done".padEnd(askW)}  result`];
  for (const r of rows) {
    const mark = r.c.status === "dropped" ? "✗" : picked.has(r.n) ? "✓" : " ";
    lines.push(`  ${mark} ${String(r.n).padStart(3)}  ${when(r.c.created_at).padEnd(12)}  ${oneLine(r.project, 12)}  ${oneLine(r.field, 20)}  ${oneLine(r.ask, askW)}  ${r.result}`);
  }
  return lines.join("\n");
}

/** Numbers of the rows in a field or topic ("physics", "physics.quantum", "quantum", "unlabeled"). */
function inCategory(rows, name) {
  const ids = name.trim().toLowerCase() === "unlabeled" ? ["unlabeled"] : resolveTopics(name);
  if (!ids) {
    throw new Error(`no field or topic "${name}"; the fields are: ${TAXONOMY.map((d) => d.id).join(", ")} (all topics: ccode training topics)`);
  }
  const want = new Set(ids);
  return rows.filter((r) => want.has(r.category) && r.c.status !== "dropped").map((r) => r.n);
}

/** Label the unlabeled sessions with the model, if it is running (quietly skipped otherwise). */
async function labelIfRunning(stateDir, env, stdout, { start = false } = {}) {
  const todo = listCandidates(stateDir).filter((c) => c.status !== "dropped" && !isLabeled(c) && Array.isArray(c.messages)).length;
  if (!todo) {
    return 0;
  }
  const coder = loadServers(env).find((s) => s.role === "coder");
  let s = null;
  try {
    s = await detectServer({ baseUrl: coder?.baseUrl ?? null });
  } catch {
    s = null;
  }
  let handle = null;
  let session = null;
  if (!s && start && coder && coder.kind !== "url") {
    stdout.write(`  starting ${coder.name} to label ${todo} session(s) …\n`);
    session = claimSession(path.join(ensurePrivateDir(path.join(stateDir, "sessions")), `label-${process.pid}`));
    handle = startServers({ servers: [coder], stateDir, sessionDir: session });
    try {
      await handle.ready("coder");
      s = await detectServer({ baseUrl: coder.baseUrl });
    } catch (err) {
      stdout.write(`  could not start it: ${err.message.split("\n")[0]}\n`);
    }
  }
  try {
    if (!s) {
      stdout.write(`  ${todo} session(s) not labeled yet (labels are made while CrowdCode™'s model runs: ccode training label)\n`);
      return 0;
    }
    const tty = Boolean(stdout.isTTY);
    const n = await labelAll(stateDir, { baseUrl: s.baseUrl, model: s.model, onProgress: (d, t) => tty && stdout.write(`\r\x1b[2K  labeling with ${s.model}: ${d}/${t}`) });
    if (tty) {
      stdout.write("\r\x1b[2K");
    }
    return n;
  } finally {
    if (handle) {
      await handle.stop().catch(() => {});
    }
    if (session) {
      removeSession(session);
    }
  }
}

/** What the approved sessions give the next `ccode train`. */
function summary(cands, picked) {
  const chosen = cands.filter((c, i) => picked.has(i + 1) && c.status !== "dropped").map((c) => ({ ...c, status: "approved" }));
  const ls = lessonsFrom(chosen);
  const pairs = ls.filter((l) => l.kind === "pair").length;
  return `${chosen.length} approved → ${pairs} correction(s) + ${ls.length - pairs} example(s) for the next \`ccode train\``;
}

function show(r) {
  const c = r.c;
  const last = [...(c.messages ?? [])].reverse().find((m) => m.role === "assistant" && typeof m.content === "string" && m.content.trim());
  return [
    `#${r.n}  ${c.run_id}  ${when(c.created_at)}  ${c.project_dir ?? ""}`,
    `asked:   ${String(firstUser(c) ?? "").trim()}`,
    `field:   ${r.field}${c.label?.summary ? ` · ${c.label.summary}` : ""}`,
    `result:  ${r.result}${c.files_changed?.length ? `; files: ${c.files_changed.join(", ")}` : ""}`,
    `model:   ${c.model?.id ?? "?"}, ${c.calls?.calls ?? 0} tool call(s), ${c.messages?.length ?? 0} messages`,
    last ? `last reply:\n    ${last.content.trim().slice(0, 800).replace(/\n/g, "\n    ")}` : "",
  ].join("\n");
}

const NOTE = "Approve only sessions whose code is yours (or Enclawed, Inc.'s) and that hold no output generated by Claude (DESIGN.md section 10).";

/**
 * `ccode training [list | review | show N | approve SEL | revoke SEL | forget SEL]`
 * SEL: numbers and ranges from the list (1-4 7), run ids, or `all`.
 */
export async function trainingCommand(rest, { env, stateDir, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr }) {
  const cmd0 = rest[0] ?? (stdin.isTTY && stdout.isTTY ? "review" : "list");
  if (cmd0 === "topics") {
    for (const d of TAXONOMY) {
      stdout.write(`${d.id.padEnd(12)} ${d.name}\n${d.topics.map((t) => `  ${t.id.padEnd(26)} ${t.name}`).join("\n")}\n`);
    }
    return 0;
  }
  if (cmd0 === "label") {
    const n = await labelIfRunning(stateDir, env, stdout, { start: true });
    stdout.write(`labeled ${n} session(s)\n`);
    return 0;
  }
  if (cmd0 === "review") {
    await labelIfRunning(stateDir, env, stdout);
  }
  const cands = listCandidates(stateDir);
  const rows = describe(cands);
  const columns = stdout.columns ?? 120;
  const sel = (args) => {
    if (args.length === 1 && args[0] === "all") {
      return rows.filter((r) => r.c.status !== "dropped" && r.c.status !== "approved").map((r) => r.n);
    }
    if (args[0] === "--category" || args[0] === "category") {
      return inCategory(rows, args.slice(1).join(" "));
    }
    return args.flatMap((a) => {
      if (/^[0-9a-f]{8}-/.test(a)) {
        const r = rows.find((x) => x.c.run_id === a);
        if (!r) {
          throw new Error(`no candidate ${a}`);
        }
        return [r.n];
      }
      return parseSelection(a, rows.length);
    });
  };
  const cmd = cmd0;
  try {
    if (!rows.length) {
      stdout.write("no sessions kept yet. Every task you finish in CrowdCode™ is kept here as a candidate (unless --no-keep-session).\n");
      return 0;
    }
    if (cmd === "list") {
      const picked = new Set(rows.filter((r) => r.c.status === "approved").map((r) => r.n));
      stdout.write(`${table(rows, picked, columns)}\n\n  ✓ approved · ${summary(cands, picked)}\n  ccode training review: choose in a picker · ccode training approve 1-4 7 · ccode training show N\n`);
      const live = liveRounds(listRounds(stateDir));
      if (live.length) {
        stdout.write(`\n  rounds learned live in a session (kept like any other round; forget one with ccode adapters remove NAME):\n${live.map((r) => `    ${r.name}  ${when(r.created)}  session ${r.session}, ${r.runs.length} task(s)`).join("\n")}\n`);
      }
      return 0;
    }
    if (cmd === "show" && rest[1]) {
      for (const n of sel(rest.slice(1))) {
        stdout.write(`${show(rows[n - 1])}\n\n`);
      }
      return 0;
    }
    if (cmd === "approve" || cmd === "revoke") {
      const ns = sel(rest.slice(1));
      if (!ns.length) {
        stdout.write(cmd === "approve" ? "nothing to approve\n" : "usage: ccode training revoke N|RUN_ID ...\n");
        return 0;
      }
      for (const n of ns) {
        setApproval(stateDir, rows[n - 1].c.run_id, cmd === "approve");
      }
      const picked = new Set(describe(listCandidates(stateDir)).filter((r) => r.c.status === "approved").map((r) => r.n));
      stdout.write(`${cmd === "approve" ? "approved" : "revoked"} ${ns.map((n) => `#${n}`).join(" ")}. ${summary(listCandidates(stateDir), picked)}${cmd === "approve" ? `\n${NOTE}` : ""}\n`);
      return 0;
    }
    if (cmd === "forget" && rest[1]) {
      const ns = sel(rest.slice(1));
      for (const n of ns) {
        fs.rmSync(path.join(trainingDir(stateDir), `${rows[n - 1].c.run_id}.json`), { force: true });
      }
      stdout.write(`forgot ${ns.map((n) => `#${n}`).join(" ")}: deleted, never trained on\n`);
      return 0;
    }
    if (cmd === "review") {
      return await review(rows, cands, { stateDir, stdin, stdout, columns });
    }
  } catch (err) {
    stderr.write(`crowdcode: ${err.message}\n`);
    return 1;
  }
  stderr.write("usage: ccode training [list | review | show N | approve N.. | revoke N.. | forget N..]   (N: 3, 1-4, a run id, or all)\n");
  return 2;
}

/** The picker: tick and untick by number, look at one, save with Enter. Ctrl+C leaves everything as it was. */
async function review(rows, cands, { stateDir, stdin, stdout, columns }) {
  const picked = new Set(rows.filter((r) => r.c.status === "approved").map((r) => r.n));
  const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
  const ask = (q) => new Promise((res) => rl.question(q, res));
  let closed = false;
  rl.on("close", () => (closed = true));
  const draw = () => {
    stdout.write(`\n${table(rows, picked, columns)}\n\n  ✓ ${summary(cands, picked)}\n`);
    stdout.write("  type numbers to tick/untick (3, 1-4 7) · c physics: tick a field (u physics: untick) · a: all · n: none · s 3: look at #3 · Enter: save · Ctrl+C: leave unchanged\n");
  };
  draw();
  try {
    for (;;) {
      const line = (await ask("  ❯ ")).trim();
      if (closed) {
        stdout.write("\n  left unchanged\n");
        return 130;
      }
      if (!line || line === "q") {
        break;
      }
      try {
        if (line === "a") {
          for (const r of rows) {
            if (r.c.status !== "dropped") {
              picked.add(r.n);
            }
          }
        } else if (line === "n") {
          picked.clear();
        } else if (/^[cu]\s+/.test(line)) {
          for (const n of inCategory(rows, line.slice(2))) {
            if (line[0] === "c") {
              picked.add(n);
            } else {
              picked.delete(n);
            }
          }
        } else if (/^s\s+/.test(line)) {
          for (const n of parseSelection(line.slice(2), rows.length)) {
            stdout.write(`\n${show(rows[n - 1])}\n`);
          }
          continue;
        } else {
          for (const n of parseSelection(line, rows.length)) {
            if (rows[n - 1].c.status === "dropped") {
              stdout.write(`  #${n} held a credential: it can never be used\n`);
            } else if (picked.has(n)) {
              picked.delete(n);
            } else {
              picked.add(n);
            }
          }
        }
      } catch (err) {
        stdout.write(`  ${err.message}\n`);
        continue;
      }
      draw();
    }
  } finally {
    rl.close();
  }
  let changed = 0;
  for (const r of rows) {
    if (r.c.status === "dropped") {
      continue;
    }
    const want = picked.has(r.n);
    if (want !== (r.c.status === "approved")) {
      setApproval(stateDir, r.c.run_id, want);
      changed++;
    }
  }
  stdout.write(`  saved (${changed} change(s)). ${summary(listCandidates(stateDir), picked)}\n${changed ? `  ${NOTE}\n` : ""}  Train with: ccode train   (see the time it takes first: ccode train --dry-run)\n`);
  return 0;
}
