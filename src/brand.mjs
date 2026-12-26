// The Enclawed CrowdCode™ header: the CrowdCode™ mark in block art (the
// Enclawed shield, its lock holding a crowd of three and </>) with the
// product, model, engine and project beside it, in the Enclawed blues on a
// color terminal; one plain line per item when the terminal is narrow, not a
// terminal, or colors are off.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SCIENCE_QUIPS } from "./quips-science.mjs";

export const PRODUCT = "Enclawed CrowdCode™";

// The Enclawed shield in block art (the Enclawed Code installer's), one
// column wider so the crowd has a center; the lock holds the crowd and </>.
// 23 columns, symmetric about column 11.
const MARK_ROWS = [
  "    ▄▄▄▄███████▄▄▄▄",
  "██▀█▀█████████████▀█▀██",
  "█▀   ███▀▄▄▄▄▄▀███   ▀█",
  "█   ▄█▀▀ ▀▀▀▀▀ ▀▀█▄   █",
  "█  ▄██  ●  ●  ●  ██▄  █",
  "▀█  ██    </>    ██  █▀",
  " ▀█▄ ▀█▄▄▄▄▄▄▄▄▄█▀ ▄█▀",
  "   ▀█▄▄▀███████▀▄▄█▀",
  "      ▀▀█▄▄▄▄▄█▀▀",
  "          ▀▀▀",
];
/** The shield alone (the screen lock's panel). */
export const MARK_ROWS_FOR_LOCK = MARK_ROWS;
const MARK_WIDTH = 23;
const TEXT_COLUMN = MARK_WIDTH + 3;
/** The mark row the text beside it starts on. */
const TEXT_ROW = 3;
/** What part of the mark a cell is: the crowd, the code tag, or the shield. */
const partOf = (row, col) => (row === 4 && col >= 6 && col <= 16 ? "crowd" : row === 5 && col >= 6 && col <= 16 ? "code" : "wall");

/** The mark alone, as plain text (README, tests). */
export const ASCII_LOGO = MARK_ROWS.join("\n");
/** Narrowest terminal the logo and a short text column fit in. */
export const LOGO_WIDTH = TEXT_COLUMN + 24;

/** The Enclawed colours as RGB (the mark's; also the bug hunt's celebrations). */
export const BRAND_RGB = Object.freeze({ blue: [74, 107, 150], light: [143, 179, 224], white: [247, 249, 252] });

const rgb = (r, g, b) => (s) => (s ? `\u001b[38;2;${r};${g};${b}m${s}\u001b[0m` : "");
const PAINT = {
  wall: rgb(74, 107, 150), // #4A6B96, the Enclawed blue
  crowd: rgb(143, 179, 224), // #8FB3E0
  code: (t) => (t ? `\u001b[1m${rgb(247, 249, 252)(t)}\u001b[0m` : ""), // #F7F9FC
};
const bold = (s) => `\u001b[1m${s}\u001b[0m`;
const dim = (s) => `\u001b[2m${s}\u001b[0m`;

function paintRow(text, row, color) {
  if (!color) {
    return text;
  }
  let out = "";
  let run = "";
  let part = null;
  [...text].forEach((ch, col) => {
    const p = ch === " " ? (part ?? "wall") : partOf(row, col);
    if (p !== part && run) {
      out += PAINT[part](run);
      run = "";
    }
    part = p;
    run += ch;
  });
  return out + (run ? PAINT[part](run) : "");
}

/** The logo with `lines` beside it (the first in bold); color optional. */
export function logoWithText(lines, { color = false } = {}) {
  const rows = MARK_ROWS.map((r, i) => {
    const text = lines[i - TEXT_ROW];
    const mark = paintRow(r, i, color);
    if (text === undefined) {
      return mark;
    }
    const pad = " ".repeat(TEXT_COLUMN - [...r].length);
    const t = !color ? text : i === TEXT_ROW ? bold(text) : dim(text);
    return `${mark}${pad}${t}`;
  });
  const rest = lines.slice(MARK_ROWS.length - TEXT_ROW).map((l) => `${" ".repeat(TEXT_COLUMN)}${color ? dim(l) : l}`);
  return [...rows, ...rest].map((l) => l.trimEnd()).join("\n");
}

/**
 * The header for an interactive session. `detail`: lines after the product
 * line (model, engine, project). Plain lines when !color or columns < LOGO_WIDTH.
 */
export function header({ version, detail = [], color = false, columns = 80 }) {
  const lines = [`${PRODUCT} ${version}`, ...detail];
  if (!color || columns < LOGO_WIDTH) {
    return lines.join("\n");
  }
  return logoWithText(lines, { color: true });
}

// ---------- the crowd's quip, under the logo at every start ----------

/** Nerdy one-liners; one is shown at every start. */
export const QUIPS = [
  "There are 10 kinds of developers: those who read binary, those who don't, and those who didn't expect a ternary joke.",
  "It works on my machine. Good news: with CrowdCode™, your machine is the cloud.",
  "A crowd of 8 billion walks into a bar. The bar throws a RangeError.",
  "We don't have bugs. We have undocumented features with strong opinions.",
  "Local models: because the cloud is just someone else's GPU fan.",
  "Every tool call gets checked. Even the polite ones. Especially the polite ones.",
  "I'd tell you a UDP joke, but you might not get it.",
  "Off-by-one errors are the second hardest problem in computing. Or the first. Possibly the third.",
  "A delete-everything command walked up to Enclawed. It is still filling out the form.",
  "git commit -m 'final'; git commit -m 'final2'; git commit -m 'really final'. Verify-then-keep is watching.",
  "Recursion: see Recursion. Guardrail: 25 iterations.",
  "The context window is 32k tokens. The coffee window is unbounded.",
  "Fine-tuning: teaching a model your habits, one LoRA at a time.",
  "A float walks into a bar and orders 0.30000000000000004 beers.",
  "Hardware root of trust. Software root of snacks.",
  "SELECT * FROM problems WHERE solution IS NULL; -- 0 rows. Good day.",
  "The S in 'prompt injection' stands for security.",
  "Undo is a human right. Enclawed keeps the snapshots.",
  "A segfault is your program asking for a hug in a language only gdb speaks.",
  "Tabs or spaces? The crowd wanted a vote. Votes can be corrupted, so: neither, the formatter decides.",
  "Weights pinned. Adapters stacked. Kettle on.",
  "My code has no bugs. It has emergent behavior.",
  "The hard things: cache invalidation, naming things, and remembering which venv you are in.",
  "while (!done) { coffee++; } // terminates, eventually",
  "The model said 'trust me'. Enclawed said 'show me the diff'.",
  "Nothing leaves your machine. Except good ideas. Those spread.",
  "Schrödinger's test: it passes until CI looks at it.",
  "404: excuse not found. Let's just fix it.",
  "Programmers count from 0. Crowds count from 8.2 billion.",
  "A merge conflict is two good ideas that haven't been introduced yet.",
  "sudo make me a sandwich. Enclawed: sandwich approved, contained.",
  "The best code is no code. The second best has tests.",
  "Your GPU is warm. Your coffee is not. Priorities are under review.",
  "Heisenbug detected: observing it has made it go away.",
  "To understand recursion, first ask a local model to explain recursion.",
  "Ctrl+C, Ctrl+V, Ctrl+Enclawed.",
  "A crowd of coders is a distributed system with snacks.",
  "Semicolons; the winks of punctuation;",
  "It's not a memory leak. The program is just very sentimental.",
  "Two threads walk into a bar. The bartender says 'one at a time, please'. Race condition: both already ordered.",
  // The basement help desk, in its own words.
  "Help desk log, day 412: the printer has achieved sentience and chosen violence.",
  "Ticket closed: 'cable was not plugged in'. Root cause: optimism.",
  "The fire suppression system is fully documented. The documentation is in the server room. The server room is on fire.",
  "Management asked for 'the internet' on a USB stick. We sent the README.",
  "Our disaster recovery plan is a sticky note that says 'don't'.",
  "The basement has no windows, two monitors each, and opinions about keyboards.",
  "Escalation path: you, then the manual, then the person who wrote the manual, then lunch.",
  "Reboot count today: 14. Things fixed by rebooting: 14. Things understood: 0.",
  "IT support, how may I deflect your call?",
  "The cloud is down? Have you checked whether it is raining?",
  // Sharper.
  "Spaghetti code is fine. It's the meatballs that kill you.",
  "Pull requests are like first dates: everyone shows their best diff and hides the 3,000-line refactor.",
  "Our commit history is a dating profile: technically accurate, strategically incomplete.",
  "The sandbox: your scripts can be as wild as they like, and nothing leaves the room.",
  "The legacy code has been seeing production for eleven years. Nobody dares ask how it started.",
  "Ship it Friday, they said. It'll be fine, they said. They now consult, mostly from a beach.",
  "Hell is other people's code. Purgatory is your own, from six months ago.",
  "The model doesn't hallucinate. It has a rich inner life and no fact-checker.",
  "Enclawed reads every command before it runs, like a nosy aunt with a security clearance.",
  "Agile: we skipped the plan, kept the meetings, and called the hangover a retrospective.",
  "Microservices: one big mess, refactored into forty small ones that can't agree where they left the keys.",
  "A good commit message explains why. A great one apologizes.",
  "Vibe coding: the code works, and nobody, including the code, could tell you why.",
  "Bleeding edge: named for what it does to your weekends.",
  "Damn the torpedoes, git push --force ahead. Enclawed has entered the chat.",
  "Code review went well. Nobody cried anywhere they could be seen.",
  "Dependency hell has 1,400 transitive packages and a shrine to the one that once broke the internet.",
  "Senior developer: has seen things in production that cannot be unseen, and git-blamed most of them on themselves.",
  "Undocumented API: the 'so, where is this going?' conversation of software.",
  "The intern ran it in prod. The intern is now senior, with excellent stories and no eyebrows.",
  "Rebasing: rewriting history so it looks like you knew what you were doing all along.",
  "Test coverage at 100%? Caught in 4K: the tests assert that true is true.",
  // Gen Z, no cap.
  "Compiled on the first try? Caught in 4K: you didn't save the file.",
  "Skill issue detected. Enclawed suggests reading the error message. Revolutionary.",
  "This function is 900 lines long. It's giving 'one more feature before bed'.",
  "Segfault at 3 a.m. is not a personality, bestie. Run the tests.",
  "The linter said your code is mid. The linter is not wrong.",
  "Touch grass? The grass has no API and terrible documentation.",
  "That merge ate and left no conflicts.",
  "POV: you named the variable temp2_final_FINAL_v3.",
  "Recursion is just a function with main character energy.",
  "Lowkey the best bug fix is deleting the feature.",
  "This code is delulu: it thinks it handles null.",
  "No cap, all tests passed. (All 0 of them.)",
  "Enclawed blocked a delete-everything command. Aura points: +1000.",
  "The global variable is the NPC of this codebase: everyone talks to it, nobody knows its backstory.",
  "Plot twist: the bug was in the test the whole time.",
  "Your stack trace is 400 lines long. Respectfully: read the first one.",
  "Brain rot is real. That's why type checkers exist.",
  "It works and you don't know why? Say less. Write a test before it changes its mind.",
  "Living rent free in my head: one regex from 2019.",
  "git blame said it was you. Ratioed by your own commit.",
  "The vibes are off: 0 tests, 1,200 lines changed, commit message 'stuff'.",
  "Understood the assignment: tests green, diff small, no console.log left behind.",
  "Imposter syndrome? Everyone's code is held together with tape. Ours is reviewed tape.",
  "W: you fixed the bug. L: it was your bug.",
  "The model invented an API that doesn't exist. It's in its delulu era.",
  "Your laptop fan is louder than the lecture. That's just the GPU eating.",
  "Big brain move: reading the docs before asking the model.",
  "Speedrunning your PhD? Enclawed still reads every command first. Any%, no glitches.",
  "Group project tip: the crowd writes the code, git remembers who did nothing.",
  "Your code has a side quest and no main quest. Fix the README.",
];

/**
 * The quips: the built-in ones, plus the person's own, one per line, from
 * $CROWDCODE_QUIPS_FILE or <config>/crowdcode/quips.txt (blank lines and
 * lines starting with # are skipped). CrowdCode™ ships only its own lines.
 */
export function allQuips({ env = process.env, readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  const config = env.XDG_CONFIG_HOME || (process.platform === "win32" && env.APPDATA) || path.join(os.homedir(), ".config");
  const file = env.CROWDCODE_QUIPS_FILE || path.join(config, "crowdcode", "quips.txt");
  let own = [];
  try {
    own = readFile(file)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .slice(0, 10_000)
      .map((l) => l.slice(0, 400));
  } catch {
    // no file of the person's own
  }
  return [...QUIPS, ...SCIENCE_QUIPS, ...own];
}

/** A quip at random, from `quips` (default: every built-in one). */
export function pickQuip(random = Math.random, quips = [...QUIPS, ...SCIENCE_QUIPS]) {
  return quips[Math.floor(random() * quips.length) % quips.length];
}

function wrap(text, width) {
  const lines = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && [...line].length + 1 + [...word].length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) {
    lines.push(line);
  }
  return lines;
}

/**
 * The quip in a speech bubble, said by the crowd (the logo's three dots):
 *
 *   ╭──────────────────────────╮
 *   │ Weights pinned. Adapters │
 *   │ stacked. Kettle on.      │
 *   ╰─┬────────────────────────╯
 *     ╰── ● ● ● the crowd
 */
export function quipBubble(text, { color = false, columns = 80 } = {}) {
  const inner = Math.max(20, Math.min(64, columns - 8));
  const lines = wrap(text, inner);
  const w = Math.max(...lines.map((l) => [...l].length));
  const frame = color ? PAINT.wall : (s) => s;
  const words = color ? (s) => `\u001b[3m${PAINT.code(s)}\u001b[0m` : (s) => s;
  const crowd = color ? PAINT.crowd : (s) => s;
  const pad = "  ";
  return [
    `${pad}${frame(`╭${"─".repeat(w + 2)}╮`)}`,
    ...lines.map((l) => `${pad}${frame("│")} ${words(l)}${" ".repeat(w - [...l].length)} ${frame("│")}`),
    `${pad}${frame(`╰─┬${"─".repeat(w)}╯`)}`,
    `${pad}  ${frame("╰──")} ${crowd("● ● ●")} ${color ? dim("the crowd") : "the crowd"}`,
  ].join("\n");
}

// ---------- the prompt ----------

/**
 * The interactive prompt, two lines of box art: the frame, the crowd, the
 * project and the model, then the input line.
 *
 *   ╭─● ● ●─[ CrowdCode™ ]─[ proj ]─[ Qwen2.5-Coder-32B-Instruct ]
 *   ╰─❯ 
 *
 * Returns { top, input }: `top` is written as is, `input` is readline's prompt.
 */
export function promptArt({ project, model, color = false, columns = 80 }) {
  const frame = color ? PAINT.wall : (s) => s;
  const crowd = color ? PAINT.crowd : (s) => s;
  const strong = color ? (s) => bold(s) : (s) => s;
  const tag = (s) => `${frame("─[")} ${s} ${frame("]")}`;
  const fit = (s, n) => ([...s].length > n ? `${[...s].slice(0, n - 1).join("")}…` : s);
  // "╭─● ● ●─[ CrowdCode™ ]" and two "─[  ]" frames take 32 columns; the project gets up to 24 of the rest.
  const room = Math.max(16, columns - 33);
  const p = fit(project, Math.min(24, Math.max(8, room - [...model].length)));
  const top = `${frame("╭─")}${crowd("● ● ●")}${tag(strong("CrowdCode™"))}${tag(p)}${tag(fit(model, Math.max(8, room - [...p].length)))}`;
  return { top, input: `${frame("╰─")}${color ? bold(PAINT.code("❯")) : "❯"} ` };
}
