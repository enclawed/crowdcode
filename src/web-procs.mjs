// CrowdCode™'s own commands (ccode setup, models, doctor, bench, train, …) run from the
// web page: each in a separate CrowdCode™ process, its output shown in the page as it
// comes, and what it asks answered there (the page offers Yes/No and numbered choices
// as buttons, and a line of text otherwise). Nothing here needs a terminal.
//
// These are the person's own commands to CrowdCode™, as typed in a terminal: each
// command decides what it does as it does there (a download goes through Enclawed's
// host rules, a fine-tuning round through its checks).

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFix, guiMode, INSTALLABLE } from "./fixes.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "crowdcode.mjs");

/** The commands the page may run (`ccode <name> …`); a session or another web page is not one. */
export const PAGE_COMMANDS = ["setup", "app-fix", "models", "doctor", "bench", "train", "training", "approvals", "install", "servers", "adapters", "conversations", "history", "guide", "receipt", "patch", "sessions"];

/**
 * In the desktop app (CROWDCODE_GUI=1) the model setup and the installs run as events the page
 * draws with progress bars (setup-events.mjs), not as text: `setup` -> `setup --events`,
 * `install llama.cpp` -> `app-fix install-runtime llama.cpp --events`.
 */
export function guiWords(args, env = process.env) {
  if (!guiMode(env)) {
    return args;
  }
  if ((args[0] === "setup" && args.length === 1) || (args[0] === "models" && (args.length === 1 || (args[1] === "use" && args.length <= 3)))) {
    return ["setup", "--events"];
  }
  if (args[0] === "install" && INSTALLABLE.includes(args[1]) && args.length === 2) {
    return ["app-fix", "install-runtime", args[1], "--events"];
  }
  return args;
}

/** A fix ({ action, args }, fixes.mjs) as the command words the page runs. */
export function fixWords(fix) {
  const f = checkFix(fix);
  if (f.action === "install-runtime") {
    return ["app-fix", "install-runtime", f.args.engine, "--events"];
  }
  if (f.action === "servers-stop" || f.action === "state-private") {
    return ["app-fix", f.action, "--events"];
  }
  if (f.action === "doctor") {
    return ["doctor"];
  }
  if (f.action === "setup" || f.action === "change-model") {
    return ["setup", "--events"];
  }
  // The menu's dialogs: the action and its checked arguments as one JSON word (never a shell line).
  return ["app-fix", f.action, JSON.stringify(f.args), "--events"];
}

/** A command line as typed ("models use Qwen/Qwen3-8B --engine llama.cpp", quotes allowed) into words. */
export function splitWords(text) {
  const out = [];
  let cur = null;
  let quote = null;
  for (const ch of String(text)) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur ??= "";
    } else if (/\s/.test(ch)) {
      if (cur !== null) {
        out.push(cur);
        cur = null;
      }
    } else {
      cur = (cur ?? "") + ch;
    }
  }
  if (quote) {
    throw Object.assign(new Error("a quote is not closed"), { status: 400 });
  }
  if (cur !== null) {
    out.push(cur);
  }
  return out;
}

/**
 * The page's commands: run(words) -> id; input(id, text); stop(id); wait(id) -> exit code.
 * Events for the page: "proc" { id, cmd }, "procOut" { id, text }, "procEnd" { id, code }.
 */
export function createProcs(hub, { env = process.env, cwd = process.cwd(), node = process.execPath, bin = BIN, log = () => {} } = {}) {
  const procs = new Map();
  let next = 1;
  return {
    /** tag: the page's own name for the dialog that started it (its events are drawn there). */
    run(words, { tag = null } = {}) {
      let args = Array.isArray(words) ? words.map(String) : splitWords(words);
      if (args[0] === "ccode" || args[0] === "crowdcode") {
        args.shift();
      }
      args = guiWords(args, env);
      if (!PAGE_COMMANDS.includes(args[0])) {
        throw Object.assign(new Error(`the page runs these CrowdCode™ commands: ${PAGE_COMMANDS.join(", ")}`), { status: 400 });
      }
      const id = next++;
      const child = spawn(node, [bin, ...args], { cwd, env: { ...env, NO_COLOR: "1", CROWDCODE_FROM_PAGE: "1" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const p = { child, code: null, done: null };
      p.done = new Promise((resolve) => {
        child.on("close", (code, signal) => {
          p.code = code ?? (signal ? 130 : 1);
          hub.emit("procEnd", { id, code: p.code });
          procs.delete(id);
          resolve(p.code);
        });
        child.on("error", (err) => {
          hub.emit("procOut", { id, text: `crowdcode: ${err.message}\n` });
        });
      });
      const out = (chunk) => hub.emit("procOut", { id, text: chunk.toString("utf8").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "") });
      child.stdout.on("data", out);
      child.stderr.on("data", out);
      child.stdin.on("error", () => {});
      procs.set(id, p);
      hub.emit("proc", { id, cmd: `ccode ${args.join(" ")}`, ...(tag ? { tag: String(tag).slice(0, 64) } : {}) });
      log(`page ran: ccode ${args.join(" ")}`);
      return id;
    },
    input(id, text) {
      const p = procs.get(Number(id));
      if (!p) {
        throw Object.assign(new Error("that command has finished"), { status: 409 });
      }
      p.child.stdin.write(`${String(text ?? "").replace(/[\r\n]+/g, " ")}\n`);
      hub.emit("procOut", { id: Number(id), text: "", answered: String(text ?? "") });
    },
    stop(id) {
      procs.get(Number(id))?.child.kill("SIGTERM");
    },
    wait(id) {
      return procs.get(Number(id))?.done ?? Promise.resolve(null);
    },
    get running() {
      return procs.size;
    },
    stopAll() {
      for (const p of procs.values()) {
        p.child.kill("SIGTERM");
      }
    },
  };
}
