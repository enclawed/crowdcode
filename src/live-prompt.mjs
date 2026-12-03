// The input line stays on screen while a task runs: output is written above it
// and the line (what the person is typing) is redrawn below after each write.
// Lines entered meanwhile are queued and run when the task ends; Ctrl+S (or
// Ctrl+X then S) sends them, and the line being typed, to the model now
// (cli.mjs lineReader, agent.mjs incoming). Commands (/..., ?...) always wait.
//
// Layout while active:
//     ...output...
//     <the output line still being written, if any>
//     <prompt><what the person is typing>        <- readline's own line
//
// Each write erases the last two parts, writes the new output, and draws them
// again. Terminals only (a pipe gets plain output).

import readline from "node:readline";

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
/** Columns a string takes on screen (escape codes take none; after a \r, what follows). */
export const visibleLength = (s) => String(s).split("\r").at(-1).replace(ANSI, "").length;
/** Rows a line of `len` visible characters takes on a terminal `cols` wide. */
export const rowsOf = (len, cols) => Math.max(1, Math.ceil(len / Math.max(1, cols)));

export function livePrompt({ out, getRl, prompt = "> " }) {
  const write = (s) => out.write(s);
  let active = false;
  let shown = false;
  let partial = "";
  let current = prompt;
  let queued = 0;
  let aside = "";
  let below = 0; // rows the cursor moved down since the input line was drawn (Enter)
  const cols = () => out.columns || 80;
  const promptNow = () => (queued ? `${current.replace(/\s*$/, "")} (${queued} queued · Ctrl+S sends now) ` : current);
  const erase = () => {
    if (!shown) {
      return;
    }
    const rl = getRl();
    // The cursor is on the input line (its last row when the typing wraps).
    const inputRows = rl ? rowsOf(visibleLength(promptNow()) + rl.line.length, cols()) - 1 : 0;
    readline.cursorTo(out, 0);
    readline.moveCursor(out, 0, -(inputRows + below + (partial ? rowsOf(visibleLength(partial), cols()) : 0)));
    below = 0;
    readline.clearScreenDown(out);
    shown = false;
  };
  const draw = () => {
    const rl = getRl();
    if (!rl) {
      return;
    }
    if (partial) {
      write(`${partial}\u001b[0m\n`);
    }
    rl.setPrompt(promptNow());
    rl.prompt(true);
    shown = true;
  };
  return {
    get active() {
      return active;
    },
    /** An Enclawed question holds the input line (what is typed there is its answer). */
    get asking() {
      return active && current !== prompt;
    },
    /** A task starts: the input line appears below its output. */
    start() {
      if (active) {
        return;
      }
      active = true;
      partial = "";
      current = prompt;
      write("\n");
      draw();
    },
    /** The task ended: the input line goes (the session's own prompt follows). */
    stop() {
      if (!active) {
        return;
      }
      erase();
      if (partial) {
        write(`${partial}\u001b[0m\n`);
      }
      partial = "";
      active = false;
    },
    /** Output while active goes above the input line. */
    write(s) {
      if (!active) {
        return write(s);
      }
      erase();
      const text = partial + String(s);
      const cut = text.lastIndexOf("\n");
      if (cut >= 0) {
        write(text.slice(0, cut + 1));
        partial = text.slice(cut + 1);
      } else {
        partial = text;
      }
      draw();
      return true;
    },
    /**
     * A question (Enclawed's) takes the input line until it is answered; null puts
     * the usual one back. What the person was typing is set aside meanwhile, so it
     * never becomes the answer, and comes back after.
     */
    setPrompt(p) {
      const rl = getRl();
      if (p != null && current === prompt && rl) {
        erase();
        aside = rl.line;
        rl.line = "";
        rl.cursor = 0;
      } else if (p == null && current !== prompt && rl) {
        erase();
        rl.line = aside;
        rl.cursor = aside.length;
        aside = "";
      }
      current = p ?? prompt;
      if (active) {
        erase();
        draw();
      }
    },
    /**
     * The person pressed Enter on `line`: readline went to the next row after it,
     * so the input line it was on is that many rows up.
     */
    entered(line) {
      if (active && shown) {
        below = rowsOf(visibleLength(promptNow()) + String(line).length, cols());
        // erase() counts the input's own rows from rl.line, which readline has emptied.
      }
    },
    /** How many lines wait to be sent (shown in the input line). */
    setQueued(n) {
      queued = n;
      if (active) {
        erase();
        draw();
      }
    },
  };
}

/** `out` with its writes going through `live` (everything else is `out`'s own). */
export function throughLive(out, live) {
  return new Proxy(out, {
    get(target, prop) {
      if (prop === "write") {
        return (s, ...rest) => (live.active ? live.write(s) : target.write(s, ...rest));
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
