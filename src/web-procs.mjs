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

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "crowdcode.mjs");

/** The commands the page may run (`ccode <name> …`); a session or another web page is not one. */
export const PAGE_COMMANDS = ["setup", "models", "doctor", "bench", "train", "training", "approvals", "install", "servers", "adapters", "conversations", "history", "guide", "receipt", "patch", "sessions"];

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
    run(words) {
      const args = Array.isArray(words) ? words.map(String) : splitWords(words);
      if (args[0] === "ccode" || args[0] === "crowdcode") {
        args.shift();
      }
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
      hub.emit("proc", { id, cmd: `ccode ${args.join(" ")}` });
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
