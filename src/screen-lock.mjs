// The screen lock: the session goes behind an animated screen until the person
// proves who they are with Enclawed's second factor (the `unlock` purpose of
// its gate: a security key, a passkey, or the code an Enclaweder checks).
// CrowdCode™ adds no check of its own; it only hides and holds the session.
//
// While locked:
// - the terminal shows its other screen (the session's screen is left as it
//   was underneath, and comes back unchanged), with an animation over all of it;
// - whatever the session writes (a running task's output, Enclawed's questions)
//   is held, and written after the unlock in the order it came;
// - every key goes to the lock only: the input line, Ctrl+C, Ctrl+Z and the
//   session's own shortcuts get nothing, so a passer-by can neither type into
//   the session nor stop it. Running tasks go on.

import { MARK_ROWS_FOR_LOCK, PRODUCT } from "./brand.mjs";

const GLYPHS = "01<>{}[]/\\|=+*#%&$@?!;:~^░▒▓";
const ESC = "\u001b[";

/** One frame: a rain of glyphs over the whole screen, the panel in the middle. */
export function renderFrame({ cols, rows, drops, panel, color, rand = Math.random }) {
  const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => " "));
  const shade = Array.from({ length: rows }, () => new Array(cols).fill(0));
  for (let x = 0; x < cols; x++) {
    const d = drops[x];
    if (!d) {
      continue;
    }
    for (let k = 0; k < d.len; k++) {
      const y = Math.floor(d.y) - k;
      if (y >= 0 && y < rows) {
        grid[y][x] = GLYPHS[Math.floor(rand() * GLYPHS.length)];
        shade[y][x] = k === 0 ? 3 : k < 3 ? 2 : 1;
      }
    }
  }
  // The panel, boxed, centred; the rain stops at its edges.
  const width = Math.min(cols - 2, Math.max(...panel.map((l) => [...l.text].length)) + 4);
  const top = Math.max(0, Math.floor((rows - panel.length - 2) / 2));
  const left = Math.max(0, Math.floor((cols - width) / 2));
  const boxLines = [{ text: "", edge: "top" }, ...panel, { text: "", edge: "bottom" }];
  boxLines.forEach((l, i) => {
    const y = top + i;
    if (y >= rows) {
      return;
    }
    const inner = width - 2;
    const chars = [...l.text].slice(0, inner - 2);
    const lead = Math.floor((inner - 2 - chars.length) / 2);
    const body = l.edge === "top" ? `╭${"─".repeat(inner)}╮` : l.edge === "bottom" ? `╰${"─".repeat(inner)}╯` : `│ ${(" ".repeat(lead) + chars.join("")).padEnd(inner - 2)} │`;
    [...body].forEach((ch, j) => {
      if (left + j < cols) {
        grid[y][left + j] = ch;
        shade[y][left + j] = l.edge ? 4 : l.strong ? 6 : l.dim ? 5 : 7;
      }
    });
  });
  const paint = (s, n) => {
    if (!color) {
      return s;
    }
    const code = { 0: "", 1: "38;2;40;70;110", 2: "38;2;80;130;190", 3: "38;2;160;205;255", 4: "38;2;120;160;210", 5: "2", 6: "1;38;2;143;179;224", 7: "38;2;232;238;247" }[n];
    return code ? `${ESC}${code}m${s}${ESC}0m` : s;
  };
  return grid
    .map((row, y) => {
      let out = "";
      let run = "";
      let cur = shade[y][0];
      row.forEach((ch, x) => {
        if (shade[y][x] !== cur) {
          out += paint(run, cur);
          run = "";
          cur = shade[y][x];
        }
        run += ch;
      });
      return out + paint(run, cur);
    })
    .join("\n");
}

/**
 * The lock for one session.
 * - unlock(io): Enclawed's gate (io: { readCode, say }); resolves when the person proved it.
 * - factorName(): what will be asked ("your Enclaweder's code", "your passkey", ...).
 * - onLock/onUnlock: told when it happens (the audit records).
 */
export function createScreenLock({ stdin, stdout, color = false, unlock, factorName = () => "Enclawed's second factor", onLock = () => {}, onUnlock = () => {}, fps = 12, rand = Math.random }) {
  let locked = false;
  let held = [];
  let savedKeys = [];
  let ownWrite = null;
  let realWrite = null;
  let timer = null;
  let drops = [];
  let state = "idle"; // idle | working | code
  let status = "";
  let code = "";
  let codePrompt = "";
  let codeDone = null;
  const dims = () => ({ cols: Math.max(20, stdout.columns || 80), rows: Math.max(8, stdout.rows || 24) });
  const reseed = () => {
    const { cols, rows } = dims();
    drops = Array.from({ length: cols }, () => (rand() < 0.55 ? { y: rand() * rows, len: 3 + Math.floor(rand() * 10), v: 0.3 + rand() * 0.9 } : null));
  };
  const panel = () => {
    const lines = MARK_ROWS_FOR_LOCK.map((t) => ({ text: t, strong: true }));
    lines.push({ text: "" }, { text: `${PRODUCT} is locked`, strong: true }, { text: "We the People AI", dim: true }, { text: "" });
    if (state === "code") {
      lines.push({ text: codePrompt.trim() || "Code:" }, { text: `> ${"•".repeat(code.length)}${"_"}` }, { text: "Enter: check it   Esc: cancel", dim: true });
    } else if (state === "working") {
      lines.push({ text: status || `checking ${factorName()} …` });
    } else {
      if (status) {
        lines.push({ text: status }, { text: "" });
      }
      lines.push({ text: `Enter: unlock with ${factorName()}` });
    }
    return lines;
  };
  const draw = () => {
    const { cols, rows } = dims();
    if (drops.length !== cols) {
      reseed();
    }
    for (const d of drops) {
      if (d) {
        d.y += d.v;
        if (d.y - d.len > rows) {
          d.y = -rand() * rows * 0.5;
          d.len = 3 + Math.floor(rand() * 10);
        }
      }
    }
    realWrite(`${ESC}H${renderFrame({ cols, rows, drops, panel: panel(), color, rand })}`);
  };
  const readCode = (prompt) =>
    new Promise((resolve) => {
      state = "code";
      codePrompt = prompt;
      code = "";
      codeDone = resolve;
      draw();
    });
  const say = (line) => {
    status = String(line).split("\n")[0].slice(0, 70);
  };
  const tryUnlock = async () => {
    state = "working";
    status = "";
    draw();
    try {
      await unlock({ readCode, say });
    } catch (err) {
      state = "idle";
      status = `not unlocked: ${String(err?.message ?? err).split("\n")[0].slice(0, 60)}`;
      draw();
      return;
    }
    finish();
  };
  const onKey = (str, key = {}) => {
    if (state === "code") {
      if (key.name === "return" || key.name === "enter") {
        const done = codeDone;
        codeDone = null;
        state = "working";
        status = "checking the code …";
        done?.(code);
      } else if (key.name === "escape") {
        const done = codeDone;
        codeDone = null;
        state = "working";
        done?.("");
      } else if (key.name === "backspace") {
        code = code.slice(0, -1);
      } else if (typeof str === "string" && /^[0-9A-Za-z]$/.test(str) && code.length < 16) {
        code += str;
      }
      draw();
      return;
    }
    if (state === "idle" && (key.name === "return" || key.name === "enter")) {
      tryUnlock();
    }
    // Everything else, Ctrl+C and Ctrl+Z included, is ignored while locked.
  };
  const finish = () => {
    clearInterval(timer);
    timer = null;
    stdin.removeListener("keypress", onKey);
    for (const l of savedKeys) {
      stdin.on("keypress", l);
    }
    savedKeys = [];
    if (ownWrite) {
      Object.defineProperty(stdout, "write", ownWrite);
    } else {
      delete stdout.write;
    }
    realWrite(`${ESC}0m${ESC}2J${ESC}?25h${ESC}?1049l`);
    locked = false;
    state = "idle";
    status = "";
    const out = held;
    held = [];
    for (const chunk of out) {
      stdout.write(chunk);
    }
    stdout.removeListener?.("resize", onResize);
    onUnlock();
  };
  const onResize = () => {
    if (locked) {
      realWrite(`${ESC}2J`);
      reseed();
      draw();
    }
  };
  return {
    get locked() {
      return locked;
    },
    /** Lock now (does nothing when already locked). */
    lock() {
      if (locked) {
        return;
      }
      locked = true;
      realWrite = stdout.write.bind(stdout);
      ownWrite = Object.getOwnPropertyDescriptor(stdout, "write") ?? null;
      // Whatever the session writes now waits for the unlock.
      stdout.write = (chunk, enc, cb) => {
        held.push(chunk);
        (typeof enc === "function" ? enc : cb)?.();
        return true;
      };
      // Every key goes to the lock only.
      savedKeys = stdin.listeners("keypress");
      stdin.removeAllListeners("keypress");
      stdin.on("keypress", onKey);
      stdout.on?.("resize", onResize);
      realWrite(`${ESC}?1049h${ESC}?25l${ESC}2J`);
      reseed();
      draw();
      timer = setInterval(draw, Math.round(1000 / fps));
      timer.unref?.();
      onLock();
    },
  };
}
